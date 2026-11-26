/** 一次执行的主流程：把模型轮次、工具阶段、外部智能体回合串起来，并处理挂起、失败与换用备选智能体。 */
import type {
  AgentBundle,
  AgentDefinition,
  ExecutionStep,
  Principal,
  Run,
  WorkEvent,
} from '../core/contracts.js';
import { executionFor } from '../core/contracts.js';
import type { Store } from '../store/store.js';
import { permits } from '../fabric/network.js';
import { responseObject } from './response-object.js';
import { ElapsedRunDeadline, Fault, checkAbort, faultOf, id } from '../core/util.js';
import { isWriteUnavailable, isCheckpointUnavailable } from '../store/checkpoint.js';
import { hasA2ATaskReceipt } from '../store/a2a-task-receipts.js';
import { commitTerminal } from './terminal-checkpoint.js';
import { RejectedToolPlan } from './model-context.js';
import { UnconfirmedRunCommit } from '../store/run-creation.js';
import { hasUnconfirmedSteps, UnconfirmedStepCommit } from '../store/step-commit.js';
import { DispatchStateConflict, UnprovedDispatch } from '../store/step-preparation.js';
import { ApprovalSuspension, SchedulingSuspension } from '../core/suspension.js';
import { ExecutionPool } from './execution-pool.js';
import { classifyFailure, terminalEventType } from './run-state.js';
import { isFallbackExempt } from '../core/errors.js';
import { agentFallbackChain, routeInspector, toTopologyHint } from './fallback.js';
import { RunTextSink } from './text-sink.js';
import { CheckpointPersistenceFailure } from '../store/run-checkpoints.js';
import { isRegistrationBoundary, PendingTerminalCommit } from '../store/terminal-publication.js';
import { validateMediaOutput } from './media-output.js';
import { boundApprovalDetail, recordProgress } from './agent-events.js';
import type { KernelRuntime } from './runtime.js';
import type { ExecutionSlice } from './types.js';
import { checkExecution } from './submission.js';
import { autoApprove, awaitApproval } from './approvals.js';
import { awaitCallerTool, callerToolIntake, parkedFailure } from './client-tools.js';
import { parkedDecisions } from '../store/parked-decisions.js';
import { nativeStepId } from './native-turn.js';
import { runAgentPass } from './agent-pass.js';
import { orchestrationMode, runOrchestration } from './orchestration.js';
import { ORCHESTRATION_PROFILES } from '../core/orchestration.js';
import { registerToolChoiceRepair, settleStructuredOutput } from './structured-output.js';
import {
  callerToolChoiceRepairPrompt,
  isForcedToolChoice,
  satisfiesToolChoice,
} from '../core/tool-choice.js';
import { imageDemand } from './images.js';
import { releaseRun } from './lifecycle.js';

export async function execute(rt: KernelRuntime, run: Run, bundle: AgentBundle): Promise<void> {
  const runId = run.id;
  const agent: AgentDefinition = {
    ...bundle.agent,
    model: run.route.model,
    provider: run.route.provider,
  };
  const controller = new AbortController();
  rt.controllers.set(runId, controller);
  const slice: ExecutionSlice = {
    progressed: false,
    tools: new ExecutionPool(agent.limits.toolConcurrency),
    boundary: (approvals = []) => {
      checkAbort(controller.signal);
      // Replaying confirmed steps is not progress; it must not trigger a yield loop.
      if (slice.progressed && rt.admission.queue.size) throw new SchedulingSuspension(approvals);
    },
  };
  const orchestration = orchestrationMode(run, agent);
  const deadlineAt =
    run.checkpoint.deadlineAt ??
    run.checkpoint.durability?.deadlineAt ??
    Date.now() +
      Math.min(
        agent.limits.timeoutMs,
        orchestration
          ? (agent.orchestration?.timeoutMs ?? ORCHESTRATION_PROFILES[orchestration].timeoutMs)
          : Infinity,
      );
  let timedOut = Date.now() >= deadlineAt;
  if (timedOut) controller.abort();
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(0, deadlineAt - Date.now()),
  );
  let nativeApprovalMs = 0;
  let activeApprovals = 0;
  let approvalStart = 0;
  const approvalElapsed = () =>
    nativeApprovalMs + (activeApprovals ? Date.now() - approvalStart : 0);
  let eventError: Fault | undefined;
  let modelPending = false;
  let releaseCommitted = true;
  let started = false;
  const writer = new RunTextSink(
    rt.store,
    run,
    () => controller.signal.aborted,
    (fault) => {
      // 输出超限直接成为本次运行的错误；落盘失败不覆盖已经记录的更早的错误。
      if (fault.code === 'output_too_large') eventError = fault;
      else eventError ??= fault;
      controller.abort();
    },
  );
  // Structured output: the answer is checked before any of it is written (structured-output.ts).
  if (run.checkpoint.outputContract) writer.hold(true);
  const external = agent.engine !== 'kernel';
  const forcedExternalChoice =
    external &&
    !!run.checkpoint.bridge?.tools.length &&
    isForcedToolChoice(run.checkpoint.toolChoice);
  let forcedChoiceMet = false;
  let forcedChoiceRetried = false;
  let pendingPreToolText = '';
  if (forcedExternalChoice) writer.hold(true);
  // 外部智能体调用了调用方工具：之前的文本已作为一条输出消息结束，结束时不再整段补发。
  let callerSplit = false;
  const callerIntake = callerToolIntake(rt.store, run, controller.signal);
  const emit = async (event: WorkEvent): Promise<Record<string, unknown> | void> => {
    if (event.type !== 'text') checkAbort(controller.signal);
    if (event.type === 'text') {
      if (controller.signal.aborted) return;
      try {
        const delta = String(event.data.delta ?? '');
        if (
          forcedExternalChoice &&
          !forcedChoiceMet &&
          !run.checkpoint.outputContract &&
          !orchestration
        ) {
          if (writer.canBuffer(pendingPreToolText.length + delta.length))
            pendingPreToolText += delta;
        } else {
          writer.emit(delta);
        }
      } catch {
        eventError = new Fault(
          'persistence_failed',
          'Output could not be persisted. Execution was stopped.',
          500,
        );
        controller.abort();
      }
    } else if (event.type === 'approval') {
      const tooLarge = external ? boundApprovalDetail(event.data) : undefined;
      if (tooLarge) {
        await emit({ type: 'progress', data: tooLarge.progress });
        return { decision: tooLarge.decision };
      }
      return writer.control(event.data, async (details) => {
        checkAbort(controller.signal);
        if (
          external &&
          (agent.access?.approval === 'auto' || (!agent.access && agent.approvals === 'auto'))
        )
          return autoApprove(rt, run, details);
        if (activeApprovals++ === 0) approvalStart = Date.now();
        try {
          return await awaitApproval(
            rt,
            run,
            `native:${id('action')}`,
            'native',
            details,
            controller.signal,
          );
        } finally {
          if (--activeApprovals === 0) nativeApprovalMs += Date.now() - approvalStart;
        }
      });
    } else if (event.type === 'client_tool') {
      if (!external || !run.checkpoint.bridge) return { error: 'Caller tools are not bridged.' };
      if (event.data.abandoned === true)
        return writer.control(event.data, callerIntake.cancel(event.data.relay_call_id));
      if (forcedExternalChoice && !forcedChoiceMet) {
        const calledName = typeof event.data.name === 'string' ? event.data.name : '';
        const known = run.checkpoint.bridge!.tools.some((t) => t.name === calledName);
        if (known && satisfiesToolChoice(run.checkpoint.toolChoice, [calledName])) {
          forcedChoiceMet = true;
          if (!run.checkpoint.outputContract && !orchestration) {
            writer.hold(false);
            if (pendingPreToolText) {
              writer.emit(pendingPreToolText);
              pendingPreToolText = '';
            }
          }
        }
      }
      // 调用前的文本结束成一条输出消息：续接后的新文本开出新消息，`delivered` 按条推进。
      return callerIntake.track(event.data.relay_call_id, (opening) =>
        writer.control(
          event.data,
          async (details) => {
            checkAbort(controller.signal);
            callerSplit ||= run.output.length > 0;
            if (activeApprovals++ === 0) approvalStart = Date.now();
            try {
              return await awaitCallerTool(rt, run, details, controller.signal, opening);
            } catch (error) {
              if (!controller.signal.aborted) {
                eventError ??= faultOf(error);
                controller.abort();
              }
              throw error;
            } finally {
              if (--activeApprovals === 0) nativeApprovalMs += Date.now() - approvalStart;
            }
          },
          (events) => rt.store.checkpointOutput(run, events),
        ),
      );
    } else {
      return writer.control(event.data, (details) => {
        checkAbort(controller.signal);
        const fault = recordProgress(rt.store, run.id, details, external);
        if (fault) {
          eventError ??= fault;
          controller.abort();
        }
      });
    }
  };
  try {
    rt.admission.starting.add(runId);
    const parked = { ...run, checkpoint: { ...run.checkpoint, deadlineAt } };
    const eligible = parked.checkpoint.suspension
      ? () => {
          if (Date.now() >= deadlineAt) throw new ElapsedRunDeadline();
          const { actions } = parkedDecisions(rt.store, parked);
          const failure = parkedFailure(actions, Date.now());
          if (failure)
            throw new Fault(failure[0], failure[1], failure[0] === 'permission_denied' ? 403 : 408);
          if (
            parked.checkpoint.suspension?.kind === 'approval' &&
            !actions.some((a) => a.status === 'approved')
          )
            throw rt.store.terminalPublications.detachedRun(runId, 'wake');
        }
      : undefined;
    const preparing = rt.store.runCheckpoints.startRun(
      run,
      deadlineAt,
      controller.signal,
      (view) => ({
        type: 'response.in_progress',
        data: { response: responseObject(view) },
      }),
      eligible,
    );
    const confirmed = typeof preparing === 'function' ? preparing : await preparing;
    if (!confirmed()) throw rt.store.terminalPublications.detachedRun(runId, 'start');
    eligible?.();
    started = true;
    rt.admission.starting.delete(runId);
    checkAbort(controller.signal);
    // Structured output: each pass is one try at the final answer; a rejected answer goes back to the
    // agent for a correction round (structured-output.ts) and the pass repeats.
    let nativeInput: string | undefined;
    for (;;) {
      let answer: string;
      const pass = (input?: string) =>
        runAgentPass(rt, run, bundle, controller.signal, slice, {
          emit,
          writer,
          approvalElapsed,
          pending: (value) => {
            modelPending = value;
          },
          failure: () => eventError,
          split: () => callerSplit,
          input,
          timedOut: () => timedOut,
        });
      if (orchestration && nativeInput === undefined) {
        writer.hold(true);
        answer = await runOrchestration(rt, run, bundle, controller.signal, slice, (input) =>
          pass(input),
        );
        if (!run.checkpoint.outputContract) {
          const finished = await writer.publishFinalOnce(answer);
          if (eventError) throw eventError;
          if (finished.length) await rt.store.checkpointOutput(run, finished);
          writer.close();
        }
      } else answer = await pass(nativeInput);
      checkAbort(controller.signal);
      if (forcedExternalChoice) {
        const calledNames = rt.store
          .approvals(run.id)
          .filter((a) => a.kind === 'client_tool')
          .map((a) => String(a.detail.tool ?? ''));
        if (!satisfiesToolChoice(run.checkpoint.toolChoice, calledNames)) {
          pendingPreToolText = '';
          forcedChoiceMet = false;
          writer.hold(true);
          if (!forcedChoiceRetried) {
            forcedChoiceRetried = true;
            await registerToolChoiceRepair(rt, run, controller.signal);
            nativeInput = callerToolChoiceRepairPrompt(
              run.checkpoint.toolChoice!,
              run.checkpoint.bridge!.tools.map((t) => t.name),
            );
            continue;
          }
          throw new Fault(
            'tool_choice_unmet',
            run.checkpoint.toolChoice?.mode === 'tool'
              ? `The agent did not invoke the required caller tool '${run.checkpoint.toolChoice.name}' even after a correction round.`
              : 'The agent did not invoke any required caller tool even after a correction round.',
            422,
          );
        }
      }
      const settled = await settleStructuredOutput(
        rt,
        run,
        agent,
        writer,
        answer,
        controller.signal,
      );
      if (eventError) throw eventError;
      if (!settled.again) break;
      nativeInput = settled.nativeInput;
    }
    checkAbort(controller.signal);
    if (agent.outputSchema) {
      const last = run.output.at(-1)?.text ?? '';
      let value: unknown;
      try {
        value = JSON.parse(last);
      } catch {
        throw new Fault('output_contract', 'Final answer is not valid JSON.', 422);
      }
      if (!rt.ajv.validate(agent.outputSchema, value))
        throw new Fault(
          'output_contract',
          'Final answer does not satisfy the published output schema.',
          422,
        );
    }
    await validateMediaOutput(rt.store, run);
    run.status = 'completed';
    run.checkpoint.phase = 'done';
    releaseCommitted = false;
    releaseCommitted = await commitTerminal(
      rt,
      run,
      controller.signal,
      () =>
        rt.store.checkpointTerminal(run, [], (view) => ({
          type: 'response.completed',
          data: { response: responseObject(view) },
        })),
      isWriteUnavailable,
    );
  } catch (error) {
    if (
      (!started && (rt.closing() || error instanceof PendingTerminalCommit)) ||
      (error instanceof PendingTerminalCommit && isRegistrationBoundary(error.boundary))
    ) {
      // Do not finalize an unstarted queue entry during shutdown, or another generation's checkpoint.
      releaseCommitted = false;
      return;
    }
    // Text accepted before cancellation or a worker error precedes any terminal event.
    const draining = writer.flush();
    if (draining) await draining;
    const suspended = error instanceof ApprovalSuspension || error instanceof SchedulingSuspension;
    if (suspended && !controller.signal.aborted && !rt.closing()) {
      const scheduling = error instanceof SchedulingSuspension;
      try {
        const registration = rt.store.registrations.park(
          run,
          scheduling ? 'scheduling' : 'approval',
          error.approvalIds,
          controller.signal,
        );
        if (registration) await registration;
        if (!controller.signal.aborted && !rt.closing()) {
          rt.admission.parked.set(runId, undefined);
          if (scheduling) rt.admission.enqueue(runId);
          return;
        }
      } catch (registrationError) {
        if (registrationError instanceof PendingTerminalCommit) {
          releaseCommitted = false;
          return;
        }
        if (registrationError instanceof ElapsedRunDeadline) timedOut = true;
        else if (!controller.signal.aborted && !rt.closing())
          eventError = new Fault(
            'persistence_failed',
            'The scheduling checkpoint could not be committed. Execution was stopped.',
            500,
          );
      }
    }
    rt.admission.clearParked(runId);
    if (error instanceof ElapsedRunDeadline) timedOut = true;
    const stepIssue = hasUnconfirmedSteps(run);
    const fault =
      (stepIssue ? new UnconfirmedStepCommit() : eventError) ??
      (suspended
        ? new Fault('shutting_down', 'The gateway shut down at a scheduling boundary.', 503)
        : isWriteUnavailable(error)
          ? new Fault(
              'persistence_failed',
              'A run checkpoint could not be committed. Execution was stopped.',
              500,
            )
          : faultOf(error));
    if (
      started &&
      !suspended &&
      !eventError &&
      !timedOut &&
      !controller.signal.aborted &&
      !rt.closing() &&
      !writer.open &&
      fallBackToNextAgent(rt, run, fault)
    )
      return;
    if (modelPending) run.metadata['oaa.usage_complete'] = 'false';
    releaseCommitted = false;
    const rejected = error instanceof RejectedToolPlan && fault === error ? error : undefined;
    const closing = rt.closing();
    // Shutdown does not turn a definitive, undispatched plan rejection into replayable work.
    const failure = {
      closing: closing && !rejected,
      timedOut,
      aborted: controller.signal.aborted && !(closing && rejected),
      hadEventError: Boolean(eventError),
    };
    delete run.checkpoint.suspension;
    const finalEvents = stepIssue
      ? []
      : (rejected?.outputEvents ?? (await writer.finish('incomplete')));
    releaseCommitted = await commitTerminal(
      rt,
      run,
      controller.signal,
      (sawStorageOutage) => {
        const step = external ? rt.store.getStep(nativeStepId(run)) : undefined;
        const unconfirmed =
          error instanceof UnconfirmedRunCommit && error.parentStep?.runId === run.id
            ? error.parentStep
            : undefined;
        const uncertain =
          !!unconfirmed ||
          !!fault.uncertain ||
          (fault.code === 'persistence_failed' &&
            step?.status === 'running' &&
            step.effect !== 'read' &&
            (sawStorageOutage ||
              isWriteUnavailable(error) ||
              (!!eventError && step.runId === run.id && hasA2ATaskReceipt(rt.store, step))));
        const classification = classifyFailure({
          ...failure,
          fault: { code: fault.code, message: fault.message, uncertain },
        });
        run.status = classification.status;
        run.error = classification.error;
        const failedStep: ExecutionStep | undefined =
          unconfirmed ??
          (step?.status === 'running' &&
          step.runId === run.id &&
          !(error instanceof DispatchStateConflict) &&
          (!(error instanceof UnprovedDispatch) || error.accepts(step.id, step))
            ? {
                ...step,
                status: uncertain ? 'uncertain' : 'failed',
                error: fault.code,
              }
            : undefined);
        rt.store.checkpointTerminal(
          run,
          finalEvents,
          (view) => ({
            type: terminalEventType(run.status),
            data: { response: responseObject(view) },
          }),
          { step: failedStep },
        );
      },
      isCheckpointUnavailable,
    );
    writer.close();
  } finally {
    rt.admission.starting.delete(runId);
    rt.store.modelTurns.release(run);
    rt.store.runCheckpoints.release(run);
    clearTimeout(timer);
    controller.abort();
    rt.controllers.delete(runId);
    if (!releaseCommitted) rt.hub.releaseRun(runId);
    else if (!run.checkpoint.suspension) {
      releaseRun(rt, run);
    }
  }
}
/**
 * 失败后换用备选智能体（`metadata["oaa.agent_fallback"]`，逗号分隔）。
 *
 * 只在「什么都还没发生」时才换：没有任何输出，没有任何工具步骤，外部智能体也还没被启动。
 * 这样换人重做不会重复任何副作用。满足条件时，把这次运行改挂到下一个备选智能体名下，
 * 重新排队，调用方看到的仍是同一个请求。返回 true 表示已经重新排队。
 */
export function fallBackToNextAgent(rt: KernelRuntime, run: Run, fault: Fault): boolean {
  const chain = agentFallbackChain(run.metadata);
  if (
    !chain.length ||
    fault.uncertain ||
    run.checkpoint.byok ||
    fault instanceof CheckpointPersistenceFailure
  )
    return false;
  if (isFallbackExempt(fault.code)) return false;
  if (run.output.length || run.checkpoint.turn !== 0) return false;
  // 外部智能体的步骤一旦进入 running，就可能已经动过手；工具步骤同理。
  if (rt.store.steps(run.id).some((step) => step.status !== 'pending')) return false;
  const granted = run.checkpoint.grantedAgents ?? [];
  // 与提交时等价的调用方：同样的智能体授权、执行级别与密钥。
  const principal: Principal = {
    name: 'agent_fallback',
    owner: run.owner,
    agents: granted,
    scopes: [],
    execution: run.checkpoint.execution ?? 'host',
    ...(run.checkpoint.hostAgents ? { hostAgents: run.checkpoint.hostAgents } : {}),
    ...(run.checkpoint.keyId ? { keyId: run.checkpoint.keyId } : {}),
  };
  let files: ReturnType<Store['file']>[];
  try {
    files = [...run.fileIds, ...run.artifactIds].map((f) => rt.store.file(f, run.owner));
  } catch {
    return false;
  }
  for (let i = 0; i < chain.length; i++) {
    const candidate = chain[i]!;
    let bundle: AgentBundle;
    try {
      if (candidate === run.agentId || !permits(granted, candidate)) continue;
      bundle = rt.store.bundle(run.owner, candidate);
      // 完整的执行级别检查（含委托链）；不通过就试链上的下一个。
      checkExecution(rt, principal, bundle.agent);
      const inspect = routeInspector(rt.hub, run.owner, bundle, files, {
        byok: false,
        sandbox: executionFor(principal, candidate) === 'sandbox',
        providerState: false,
        clientTools: !!run.checkpoint.bridge,
        images: imageDemand(run.images),
      });
      const route = rt.router.select(run.owner, bundle.digest, bundle.agent, 'auto', (p, m) =>
        toTopologyHint(inspect(p, m)),
      );
      if (!inspect(route.provider, route.model).available) continue;
      const from = run.agentId;
      run.agentId = candidate;
      run.digest = bundle.digest;
      run.route = route;
      run.error = null;
      run.status = 'queued';
      run.metadata = {
        ...run.metadata,
        'oaa.agent_fallback': chain.slice(i + 1).join(','),
        'oaa.fallback_from': [run.metadata['oaa.fallback_from'], from].filter(Boolean).join(','),
      };
      // 新智能体从干净的对话开始：不带上一个智能体的 provider 状态、系统指令和会话句柄。
      run.checkpoint.messages = run.checkpoint.messages.map(({ role, content }) => ({
        role,
        content,
      }));
      delete run.checkpoint.modelInstructions;
      delete run.checkpoint.nativeState;
      delete run.checkpoint.offeredTools;
      delete run.checkpoint.pending;
      run.checkpoint.phase = 'model';
      run.checkpoint.suspension = { kind: 'scheduling', approvalIds: [] };
      rt.admission.parked.set(run.id, undefined);
      rt.store.checkpointReassigned(run, [
        {
          type: 'run.queued',
          data: { reason: 'agent_fallback', from, to: candidate, error: fault.code },
        },
      ]);
      rt.hub.releaseRun(run.id);
      if (rt.admission.parked.has(run.id)) rt.admission.enqueue(run.id);
      return true;
    } catch {
      // 这个备选不可用（已下架、没有可用线路等）：试下一个。
      continue;
    }
  }
  return false;
}
