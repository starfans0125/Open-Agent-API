/** 外部智能体回合：把一整轮交给执行机器并落盘它的回复与产物。 */
import { runSandboxed } from '../core/contracts.js';
import type {
  AgentBundle,
  AgentDefinition,
  ExecutionStep,
  Run,
  WorkEvent,
  ArtifactPayload,
} from '../core/contracts.js';
import { Fault, checkAbort, faultOf, StepCheckpointFailure } from '../core/util.js';
import { RunTextSink } from './text-sink.js';
import { UnconfirmedStepCommit, retainRefusedStep } from '../store/step-commit.js';
import { UnprovedDispatch } from '../store/step-preparation.js';
import { addUsage } from './run-state.js';
import { storeNativeArtifacts } from './agent-events.js';
import type { KernelRuntime } from './runtime.js';
import { projectBrief } from './project-memory.js';
import { mediaInstruction } from '../core/media.js';
import { callerToolChoiceInstruction } from '../core/tool-choice.js';
import { a2aReceiptObservation } from '../core/a2a-receipt.js';
import { AcpAbortUsageFault } from '../core/acp-turn-usage.js';
import { recordA2ATaskReceipt } from '../store/a2a-task-receipts.js';
import { adapterPlanningRecoveryStep, planningEffect } from '../store/step-recovery.js';

/**
 * 运行一个外部智能体（Claude Code、Codex、Antigravity、ACP、A2A、适配器）的一整轮：
 * 记录步骤、派发给执行机器、落盘它的回复和生成的文件，最后提交检查点。
 * 外部智能体是不透明的执行单元：这里不拆它内部的工具调用，也不假设它的副作用可以重放。
 */
export async function runNativeAgent(
  rt: KernelRuntime,
  run: Run,
  bundle: AgentBundle,
  agent: AgentDefinition,
  signal: AbortSignal,
  session: {
    emit: (event: WorkEvent) => Promise<Record<string, unknown> | void>;
    writer: RunTextSink;
    /** 已经花在等待审批上的时间，不计入这个智能体的执行耗时。 */
    approvalElapsed: () => number;
    /** 标记「模型调用进行中」，失败时据此判断用量是否完整。 */
    pending: (value: boolean) => void;
    /** 事件处理过程中记录下来的错误（落盘失败、输出超限）。 */
    failure: () => Fault | undefined;
    /** 桥接调用把流式文本分成了多条输出消息：结束时不再整段补发 `text`。 */
    split?: () => boolean;
    /** A correction prompt for the resumed session (structured output); the run's own input otherwise. */
    input?: string;
  },
): Promise<string> {
  const prior = rt.store.getStep(nativeStepId(run));
  const planning = run.metadata['oaa.tools_disabled'] === 'true';
  if (planning && prior?.status === 'completed') {
    const value = prior.result?.value as { text?: unknown } | undefined;
    if (typeof value?.text === 'string') return value.text;
  }
  // A run can already be queued by an older gateway. Recheck the step before handing it off.
  const corrected = planning && prior ? adapterPlanningRecoveryStep(prior) : undefined;
  if (corrected) rt.store.step(corrected);
  if ((corrected ?? prior)?.status === 'uncertain')
    throw new Fault(
      'reconciliation_required',
      'Reconcile the original native step before resuming.',
      409,
      true,
    );
  const nativeKey = run.checkpoint.byok ? rt.byokKeys.get(run.id) : undefined;
  if (run.checkpoint.byok && nativeKey === undefined)
    throw new Fault(
      'byok_key_required',
      'This run uses a caller-supplied provider key that the gateway no longer holds. Resume it with the X-OAA-Provider-Key header.',
      409,
    );
  const nativeStep: ExecutionStep = {
    id: nativeStepId(run),
    runId: run.id,
    callId: 'native',
    name: agent.engine,
    effect: planning ? planningEffect(agent.engine) : 'unknown',
    status: 'pending',
    arguments: { model: agent.model },
  };
  const preparing = rt.store.prepareSteps(run, [{ step: nativeStep }], signal);
  if (preparing) await preparing;
  const nativeStarted = Date.now();
  const wantsReceipts = agent.engine.startsWith('adapter/');
  let receiptWorker: string | undefined;
  const accountUsage = (usage: Run['usage'], acpTurn = false) => {
    // ACP reports per turn, including a new attempt after explicit reconciliation.
    if (acpTurn || session.input !== undefined) addUsage(run, usage);
    else run.usage = usage;
    session.pending(false);
    if (!usage) run.metadata['oaa.usage_complete'] = 'false';
  };
  session.pending(true);
  const result = await rt.hub
    .execute(
      {
        kind: 'native',
        ...(planning ? { toolsDisabled: true } : {}),
        agent,
        input:
          (session.input ??
            (run.checkpoint.handoffBrief
              ? `${run.checkpoint.handoffBrief}\n\n新要求：\n${run.input}`
              : run.input) +
              (run.checkpoint.bridge?.tools.length
                ? callerToolChoiceInstruction(
                    run.checkpoint.toolChoice,
                    run.checkpoint.bridge.tools.map((t) => t.name),
                  )
                : '')) +
          projectBrief(rt.store, run) +
          mediaInstruction(run.checkpoint.media),
        nativeState: run.checkpoint.nativeState,
        ...(wantsReceipts ? { a2aReceipts: true } : {}),
        context: await rt.context(run),
        ...(runSandboxed(run) ? { isolation: 'sandbox' as const } : {}),
        ...(nativeKey !== undefined ? { credential: { apiKey: nativeKey } } : {}),
        ...(run.checkpoint.bridge?.tools.length
          ? { clientTools: run.checkpoint.bridge.tools.map((t) => ({ ...t })) }
          : {}),
      },
      bundle,
      signal,
      async (event) => {
        if (event.type !== 'a2a_receipt') return session.emit(event);
        const observation = a2aReceiptObservation.safeParse(event.data);
        if (!receiptWorker || !observation.success)
          throw new Fault(
            'invalid_protocol',
            'Worker sent an invalid A2A task receipt.',
            502,
            true,
          );
        try {
          await recordA2ATaskReceipt(
            rt.store,
            run,
            nativeStep,
            receiptWorker,
            observation.data,
            signal,
          );
        } catch {
          throw new Fault(
            'persistence_failed',
            'Could not confirm the A2A task receipt.',
            500,
            true,
          );
        }
        return { recorded: true };
      },
      {
        requireStartReceipt: true,
        preferred:
          typeof run.checkpoint.nativeState?.nodeId === 'string'
            ? run.checkpoint.nativeState.nodeId
            : undefined,
        onStart: (node, fence) => {
          if (wantsReceipts) receiptWorker = rt.hub.a2aReceiptWorker(node);
          nativeStep.status = 'running';
          nativeStep.nodeId = node;
          nativeStep.startedAt = Date.now();
          return rt.store.prepareSteps(run, [{ step: nativeStep }], signal, fence);
        },
      },
    )
    .catch((error) => {
      if (error instanceof AcpAbortUsageFault) accountUsage(error.usage, true);
      if (error instanceof UnprovedDispatch)
        retainRefusedStep(run, nativeStep, error.owns, (s) => error.accepts(nativeStep.id, s));
      rt.router.record(
        run,
        Math.max(0, Date.now() - nativeStarted - session.approvalElapsed()),
        faultOf(error).code,
      );
      throw error;
    });
  rt.router.record(run, Math.max(0, result.executionMs - session.approvalElapsed()));
  const native = result.result as {
    text: string;
    nativeState: Record<string, unknown>;
    usage: Run['usage'];
    artifacts?: ArtifactPayload[];
  };
  checkAbort(signal);
  // 流式路径攒下的增量按流式的错误语义落盘；整段补发的文本保持原有的直接报错语义。
  if (!session.writer.open && native.text && !session.split?.()) {
    session.writer.emit(native.text);
    await session.writer.flush(true);
  } else await session.writer.flush();
  const failure = session.failure();
  if (failure) throw failure;
  run.checkpoint.nativeState = { ...native.nativeState, nodeId: result.nodeId };
  accountUsage(native.usage, native.nativeState.transport === 'acp');
  // 产物全部校验并落盘之后，步骤完成、产物 ID 与检查点才在同一次提交里落盘。
  const artifactIds = await storeNativeArtifacts(
    rt.store,
    run,
    bundle.agent.allowedNodes,
    native.artifacts,
    signal,
  );
  checkAbort(signal);
  nativeStep.status = 'completed';
  if (run.checkpoint.orchestration || planning)
    nativeStep.result = { value: { text: native.text } };
  try {
    await rt.store.checkpointNativeStep(
      run,
      nativeStep,
      await session.writer.finish('completed'),
      artifactIds,
    );
  } catch (error) {
    if (error instanceof UnconfirmedStepCommit) throw error;
    throw new StepCheckpointFailure(
      'Could not persist the completed native step.',
      nativeStep.effect !== 'read',
    );
  }
  session.writer.close();
  return native.text;
}

/** The step of the external agent's turn: the first round `native_<run>`, each correction round its own. */
export const nativeStepId = (run: Run): string =>
  `native_${run.id}${run.checkpoint.orchestration?.activeStage ? `_o${run.checkpoint.orchestration.activeStage}` : ''}${run.metadata['oaa.tool_choice_retries'] ? `_tc${run.metadata['oaa.tool_choice_retries']}` : ''}${run.checkpoint.outputContract?.used ? `_r${run.checkpoint.outputContract.used}` : ''}`;
