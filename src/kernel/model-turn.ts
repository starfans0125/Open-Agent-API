/** 模型轮次：工作区上下文、系统指令、调用模型（第一轮失败时可换线路重试）并落盘回复。 */
import { runSandboxed } from '../core/contracts.js';
import type {
  AgentBundle,
  AgentDefinition,
  ModelResult,
  Run,
  WorkContext,
  WorkEvent,
  ModelMark,
  Work,
} from '../core/contracts.js';
import { bindModelRequest } from './model-request.js';
import {
  baseModelInstructions,
  RejectedToolPlan,
  modelContextWitness,
  modelTurnLimit,
} from './model-context.js';
import type { NodeHub } from '../fabric/network.js';
import { asRoutingStrategy } from './routing.js';
import { Fault, checkAbort, faultOf, id } from '../core/util.js';
import type { ModelPermit } from '../store/model-turns.js';
import type { EventInput } from '../store/output.js';
import { captureModelAnswer } from './model-answer.js';
import { clientModelBoundary, modelBridgePolicy } from './model-bridge-policy.js';
import { addUsage } from './run-state.js';
import { outputTokenCap } from './invocation.js';
import { LIMITS } from '../core/limits.js';
import { isRouteRetryable } from '../core/errors.js';
import { toTopologyHint } from './fallback.js';
import { RunTextSink } from './text-sink.js';
import type { KernelRuntime } from './runtime.js';
import type { ExecutionSlice } from './types.js';
import * as clientTools from './client-tools.js';
import { imageDemand, messageImages } from './images.js';
import { isForcedToolChoice, type ToolChoicePolicy } from '../core/tool-choice.js';
import {
  canNativeStreamStructured,
  type NativeTurnControls,
} from '../providers/structured-wire.js';
import { localWorkerConfig } from '../fabric/runnability.js';

export async function context(rt: KernelRuntime, run: Run): Promise<WorkContext> {
  const files = [];
  for (const f of run.fileIds) files.push(await rt.store.filePayload(f, run.owner));
  for (const f of run.artifactIds) {
    const p = await rt.store.filePayload(f, run.owner);
    files.push({ ...p, workspacePath: `outputs/${p.name}` });
  }
  if (files.reduce((sum, f) => sum + f.content.length, 0) > LIMITS.workspaceTransferBytes)
    throw new Fault('workspace_too_large', 'Workspace transfer exceeds limit.', 413);
  const images = (run.images ?? []).flatMap((i) =>
    i.kind === 'file'
      ? [{ fileId: i.fileId, mime: i.mime, workspacePath: `inputs/${i.fileId}/${i.name}` }]
      : [],
  );
  return {
    runId: run.id,
    sessionId: run.sessionId,
    owner: run.owner,
    digest: run.digest,
    files,
    ...(images.length ? { images } : {}),
    ...(run.subject ? { subject: run.subject } : {}),
    ...(run.trace ? { trace: run.trace } : {}),
  };
}
export function instructions(
  bundle: AgentBundle,
  context: WorkContext,
  toolNames: string[],
): string {
  const loader = bundle.agent.tools.find(
    (t) =>
      t.handler.kind === 'builtin' && t.handler.name === 'read_skill' && toolNames.includes(t.name),
  );
  const skills = (loader ? bundle.agent.skills : [])
    .map(
      (s) =>
        `- ${s.name}: ${s.description}; load with ${loader!.name}({"path":${JSON.stringify(s.path)}})`,
    )
    .join('\n');
  const inputs = context.files.map((f) => f.workspacePath ?? `inputs/${f.id}/${f.name}`).join('\n');
  const missing = bundle.agent.tools.filter((t) => !toolNames.includes(t.name)).map((t) => t.name);
  return `${baseModelInstructions(bundle.agent.instructions)}${skills ? `Available skills (load full instructions when relevant):\n${skills}\n` : ''}${missing.length ? `Unavailable optional tools (do not invoke or claim to have used): ${missing.join(', ')}.\n` : ''}${inputs ? `Available files:\n${inputs}\n` : ''}`;
}
/**
 * 跑一轮模型：检查上限、确认执行条件、调用模型（第一轮失败时可换一条线路重试）、
 * 校验并落盘模型的回复，然后决定下一步是执行工具还是结束。
 */
export async function runModelTurn(
  rt: KernelRuntime,
  run: Run,
  bundle: AgentBundle,
  agent: AgentDefinition,
  signal: AbortSignal,
  slice: ExecutionSlice,
  session: {
    emit: (event: WorkEvent) => Promise<Record<string, unknown> | void>;
    writer: RunTextSink;
    /** 标记「模型调用进行中」，失败时据此判断用量是否完整。 */
    pending: (value: boolean) => void;
    /** 事件处理过程中记录下来的错误（落盘失败、输出超限）。 */
    failure: () => Fault | undefined;
    /** 整个运行是否已经超过截止时间。 */
    timedOut: () => boolean;
  },
): Promise<void> {
  const limit = modelTurnLimit(run, agent.limits);
  if (limit) throw limit;
  const context = await rt.context(run);
  const callerKey = run.checkpoint.byok ? rt.byokKeys.get(run.id) : undefined;
  if (run.checkpoint.byok && callerKey === undefined)
    throw new Fault(
      'byok_key_required',
      'This run uses a caller-supplied provider key that the gateway no longer holds. Resume it with the X-OAA-Provider-Key header.',
      409,
    );
  const triedRoutes = new Set<string>([run.route.id]);
  const outputCap = outputTokenCap(run.metadata, agent.limits.maxOutputTokens);
  let mark: ModelMark | undefined;
  let permit: ModelPermit;
  let routeEvent: EventInput | undefined;
  let requestInstructions: string;
  let pinnedAtHandoff: boolean;
  let bridgePolicy: ReturnType<typeof modelBridgePolicy>;
  let work: Awaited<ReturnType<NodeHub['execute']>>;
  for (let routeAttempt = 0; ; routeAttempt++) {
    const availability = rt.hub.availability(
      run.owner,
      agent,
      context.files,
      undefined,
      run.digest,
      !!run.checkpoint.byok,
      runSandboxed(run),
      run.checkpoint.messages.some((m) => !!m.providerState),
      false,
      imageDemand(messageImages(run)),
    );
    if (!availability.available)
      throw new Fault(
        availability.reasons.some((reason) => reason.code === 'node_draining') ||
          availability.tools.some(
            (tool) =>
              tool.required &&
              !tool.available &&
              tool.reasons.some((reason) => reason.code === 'node_draining'),
          )
          ? 'node_draining'
          : 'capability_unavailable',
        'Required execution capabilities are no longer available. Inspect node placement before resuming.',
        503,
      );
    const offeredTools = clientModelBoundary(run) ? [] : availability.toolNames;
    // Model-turn boundaries ride in checkpoints that are written anyway (no extra events).
    mark = {
      receipt: id('attempt'),
      turn: run.checkpoint.turn + 1,
      attempt: routeAttempt,
      route: run.route.id,
      start: Date.now(),
    };
    const events = routeEvent ? [routeEvent] : [];
    if (availability.status === 'degraded' && routeAttempt === 0)
      events.push({
        type: 'tools.unavailable',
        data: {
          tools: availability.tools
            .filter((t) => !t.available)
            .map((t) => ({ name: t.name, reasons: t.reasons })),
        },
      });
    let generated: string | undefined;
    const currentInstructions = () =>
      run.checkpoint.modelInstructions ??
      (generated ??= instructions(bundle, context, availability.toolNames));
    permit = await rt.store.modelTurns.prepare(
      run,
      mark,
      offeredTools,
      LIMITS.modelTurnMarks,
      events,
      signal,
      () =>
        modelContextWitness([
          { role: 'system', content: currentInstructions() },
          ...run.checkpoint.messages,
        ]),
    );
    mark = run.checkpoint.marks!.at(-1)!;
    // Waiting for the writer can replace the live checkpoint. The handoff must verify this view.
    requestInstructions = currentInstructions();
    pinnedAtHandoff = run.checkpoint.modelInstructions !== undefined;
    const messages = [
      {
        role: 'system' as const,
        content: requestInstructions,
      },
      ...run.checkpoint.messages,
    ];
    const rawChoice = run.checkpoint.toolChoice;
    const callerToolCompleted =
      !!run.checkpoint.bridge?.tools.length &&
      rt.store
        .steps(run.id)
        .some(
          (s) =>
            s.status === 'completed' && run.checkpoint.bridge!.tools.some((t) => t.name === s.name),
        );
    const toolsOff =
      !!run.checkpoint.bridge?.tools.length && run.metadata['oaa.tools_disabled'] === 'true';
    const forceFirstCallerTurn =
      !toolsOff &&
      isForcedToolChoice(rawChoice) &&
      !callerToolCompleted &&
      run.checkpoint.turn === 0;
    const bridgeForTurn =
      toolsOff || rawChoice?.mode === 'none' ? undefined : run.checkpoint.bridge;
    const offeredForTurn =
      forceFirstCallerTurn && rawChoice.mode === 'required' && bridgeForTurn?.tools.length
        ? []
        : offeredTools;
    const bound = clientTools.withClientBindings(agent, offeredForTurn, bridgeForTurn);
    bridgePolicy = modelBridgePolicy(
      run,
      offeredTools,
      forceFirstCallerTurn,
      callerToolCompleted,
      bound,
    );
    let effectiveToolChoice: ToolChoicePolicy | undefined;
    if (toolsOff) effectiveToolChoice = { mode: 'none' };
    else if (forceFirstCallerTurn) {
      effectiveToolChoice =
        rawChoice.mode === 'tool'
          ? { mode: 'tool', name: clientTools.clientToolAlias(rawChoice.name) }
          : { mode: 'required' };
    } else if (isForcedToolChoice(rawChoice)) {
      effectiveToolChoice = { mode: 'auto' };
    } else if (rawChoice?.mode === 'auto') {
      effectiveToolChoice = { mode: 'auto' };
    } else if (
      rawChoice?.mode === 'none' &&
      (bound.toolNames.length === 0 || run.metadata['oaa.tool_boundary'] === 'client')
    ) {
      effectiveToolChoice = { mode: 'none' };
    }
    const pureContract = run.checkpoint.outputContract
      ? (() => {
          const { repairs: _r, used: _u, ...rest } = run.checkpoint.outputContract;
          return rest;
        })()
      : undefined;
    const controls: NativeTurnControls | undefined =
      effectiveToolChoice || pureContract
        ? {
            ...(pureContract ? { outputContract: pureContract } : {}),
            ...(effectiveToolChoice ? { toolChoice: effectiveToolChoice } : {}),
          }
        : undefined;
    if (
      run.checkpoint.outputContract &&
      run.checkpoint.outputContract.repairs === 0 &&
      !run.checkpoint.orchestration &&
      !session.writer.open
    ) {
      const providerKind = localWorkerConfig(rt.hub)?.providers[agent.provider]?.kind;
      const hasActiveTools = bound.toolNames.length > 0 && effectiveToolChoice?.mode !== 'none';
      session.writer.hold(!canNativeStreamStructured(providerKind, pureContract!, hasActiveTools));
    }
    const modelStarted = Date.now();
    rt.router.beginProbe(run.owner, run.digest, run.route.id);
    try {
      const current = mark;
      const request: Extract<Work, { kind: 'model' }> = {
        kind: 'model',
        ...bound,
        ...(bridgePolicy?.geminiInitialOffer
          ? { geminiInitialOffer: bridgePolicy.geminiInitialOffer }
          : {}),
        ...(bridgePolicy?.replay
          ? {
              bridgeReplay: bridgePolicy.replay,
              // Keep disabled caller declarations available for verifying the old prefix, not in toolNames.
              agent: bridgeForTurn
                ? bound.agent
                : clientTools.withClientBindings(agent, offeredTools, run.checkpoint.bridge).agent,
            }
          : {}),
        ...(clientModelBoundary(run) ? { toolBoundary: 'client' as const } : {}),
        ...(outputCap < agent.limits.maxOutputTokens ? { maxOutputTokens: outputCap } : {}),
        ...(controls ? { controls } : {}),
        messages,
        context,
        ...(callerKey !== undefined ? { credential: { apiKey: callerKey } } : {}),
      };
      work = await rt.hub.execute(request, bundle, signal, session.emit, {
        requireStartReceipt: true,
        checkRequest: bindModelRequest(request, permit),
        onStart: (_node, fence) => fence.verifyAtHandoff(permit.verify),
        onDispatched: (at) => {
          permit.dispatched();
          current.dispatched = at;
          session.pending(true);
        },
      });
      mark.end = Date.now();
      mark.status = 'completed';
      rt.router.record(run, work.executionMs);
      break;
    } catch (error) {
      mark.end ??= Date.now();
      mark.status = signal.aborted ? 'cancelled' : 'failed';
      const errCode = faultOf(error).code;
      rt.router.record(run, Date.now() - modelStarted, errCode);
      const canCascade =
        run.checkpoint.turn === 0 &&
        !session.writer.open &&
        !run.previousId &&
        run.route.mode === 'auto' &&
        !signal.aborted &&
        !session.timedOut() &&
        !rt.closing() &&
        routeAttempt < 3 &&
        isRouteRetryable(errCode);
      if (!canCascade) throw error;
      const fallbacks = rt.router.cascade(
        run.owner,
        run.digest,
        bundle.agent,
        (p, m) =>
          toTopologyHint(
            rt.hub.availability(
              run.owner,
              { ...bundle.agent, provider: p, model: m },
              context.files,
              undefined,
              run.digest,
              !!run.checkpoint.byok,
              runSandboxed(run),
              false,
              false,
              imageDemand(messageImages(run)),
            ),
          ),
        {
          input: run.input,
          metadata: run.metadata,
          strategy: asRoutingStrategy(run.metadata?.['oaa.routing_strategy']),
        },
        triedRoutes,
      );
      const nextRoute = fallbacks[0];
      if (!nextRoute) throw error;
      triedRoutes.add(nextRoute.id);
      const prevRoute = { ...run.route };
      run.route = {
        id: nextRoute.id,
        provider: nextRoute.provider,
        model: nextRoute.model,
        mode: 'auto',
      };
      agent.provider = nextRoute.provider;
      agent.model = nextRoute.model;
      run.metadata['oaa.failover_from'] = prevRoute.id;
      run.metadata['oaa.failover_count'] = String(routeAttempt + 1);
      session.pending(false);
      routeEvent = {
        type: 'route.failover',
        data: {
          from_route: prevRoute.id,
          from_model: prevRoute.model,
          to_route: nextRoute.id,
          to_model: nextRoute.model,
          reason: errCode,
          attempt: routeAttempt + 1,
        },
      };
    }
  }
  checkAbort(signal);
  const answer = captureModelAnswer(
    work.result as ModelResult,
    permit.admittedContext,
    requestInstructions,
    () =>
      pinnedAtHandoff ? requestInstructions : baseModelInstructions(bundle.agent.instructions),
    bridgePolicy?.stamp,
  );
  // 流式路径攒下的增量按流式的错误语义落盘；整段补发的文本保持原有的直接报错语义。
  if (!session.writer.open && answer.text) {
    session.writer.emit(answer.text);
    await session.writer.flush(true);
  } else await session.writer.flush();
  const failure = session.failure();
  if (failure) throw failure;
  const account = (view: Run) => {
    if (answer.usage) addUsage(view, answer.usage);
    else view.metadata['oaa.usage_complete'] = 'false';
    view.checkpoint.turn++;
  };
  const decision = answer.decision;
  if (decision.kind === 'invalid') {
    // The rejected answer still consumed this turn and its reported tokens.
    account(run);
    session.pending(false);
    throw decision.fault;
  }
  const outputEvents = await session.writer.finish('completed');
  const rejected = await rt.store.modelTurns.finish(run, permit, outputEvents, (next) => {
    account(next);
    const completed = next.checkpoint.marks!.at(-1)!;
    Object.assign(completed, {
      dispatched: mark?.dispatched,
      end: mark?.end,
      status: 'completed',
      calls: answer.calls,
    });
    if (decision.kind === 'refused') {
      next.checkpoint.pending = [];
      return decision.fault.code === 'context_limit'
        ? (modelTurnLimit(next, agent.limits) ?? decision.fault)
        : decision.fault;
    }
    const message = decision.message;
    const refused = bridgePolicy?.reject(
      message,
      next,
      () => rt.store.bundle(next.owner, next.agentId, next.digest).agent,
    );
    if (refused) {
      next.checkpoint.pending = [];
      return refused;
    }
    next.checkpoint.messages.push(message);
    if (message.providerState) next.checkpoint.modelInstructions ??= requestInstructions;
    next.checkpoint.pending = message.tool_calls;
    next.checkpoint.phase = message.tool_calls.length ? 'tools' : 'done';
    return undefined;
  });
  session.pending(false);
  if (rejected) throw new RejectedToolPlan(rejected, outputEvents);
  session.writer.close();
  checkAbort(signal);
  slice.progressed = true;
  if (run.checkpoint.phase !== 'done') slice.boundary();
}
