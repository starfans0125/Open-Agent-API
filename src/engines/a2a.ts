/**
 * Minimal A2A (Agent2Agent) client that turns a remote A2A agent into an OAA engine
 * (`adapter/<name>` with `transport: "a2a"`), using the JSON-RPC 2.0 binding over HTTPS.
 *
 * Requests follow A2A 1.0 by default (`SendStreamingMessage` / `SendMessage` / `CancelTask`,
 * `A2A-Version: 1.0`, `ROLE_USER`, parts without `kind`); `protocolVersion: "0.3"` selects the
 * 0.3 forms (`message/stream` / `message/send` / `tasks/cancel`, `kind` discriminators). Responses
 * of either version are accepted, as the 1.0 migration notes recommend during the transition.
 *
 * Text parts of agent messages and artifacts become output; status updates become progress;
 * `contextId` keeps the conversation across turns. Only owner-configured endpoints are contacted,
 * only when a task runs or the owner requests a check; credentials stay in the worker environment.
 */
import { randomUUID } from 'node:crypto';
import type { AgentDefinition } from '../core/contracts.js';
import type { WorkerConfig } from '../config/config.js';
import { validateEndpoint } from '../config/config.js';
import type { NativeResult } from './native.js';
import { Fault, checkAbort, faultOf, redact, sha } from '../core/util.js';
import {
  A2A_LOOKUP_MS,
  a2aTaskReceipt,
  a2aTaskObservation,
  type A2AReceiptObservation,
  type A2ATaskReceipt,
  type A2ATaskObservation,
} from '../core/a2a-receipt.js';
import { readResponseText, readSseStream } from '../providers/http-stream.js';
import { AGENT_IO_LIMITS, bounded, record, type Emit } from './shared.js';
import {
  eventOf,
  exactA2APeerId,
  invalidA2AReply,
  matchingA2AReply,
  partsText,
  stateName,
} from './a2a-response.js';

type Json = Record<string, unknown>;
export type A2AAdapterConfig = Extract<WorkerConfig['adapters'][string], { transport: 'a2a' }>;
export type FetchLike = typeof fetch;
const MAX_TEXT = AGENT_IO_LIMITS.textChars;
const MAX_STREAM_BYTES = AGENT_IO_LIMITS.frameBytes;
const FINISHED_TASK = new Set(['completed', 'failed', 'rejected', 'canceled']);
const TURN_END = new Set([...FINISHED_TASK, 'input-required', 'auth-required']);

function headers(
  adapter: A2AAdapterConfig,
  accept: string,
  version: '1.0' | '0.3',
): Record<string, string> {
  const token = adapter.tokenEnv ? process.env[adapter.tokenEnv] : undefined;
  if (adapter.tokenEnv && !token)
    throw new Fault('adapter_not_configured', `Set ${adapter.tokenEnv} on this worker.`, 503);
  return {
    'content-type': 'application/json',
    accept,
    // An absent header means 0.3 to a 1.0 server, so it is only sent for 1.0.
    ...(version === '1.0' ? { 'a2a-version': '1.0' } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

function configuredPeer(adapter: A2AAdapterConfig) {
  validateEndpoint(adapter.url);
  const version = adapter.protocolVersion ?? '1.0';
  const fixed = headers(adapter, 'application/json', version);
  // Only the digest is persisted. A credential or endpoint change revokes this receipt's use.
  const peer = sha(JSON.stringify([adapter.url, version, fixed.authorization ?? null]));
  return { url: adapter.url, version, fixed, peer };
}

function rpcFor(peer: ReturnType<typeof configuredPeer>, fetchImpl: FetchLike) {
  return (method: string, params: Json, accept: string, signal: AbortSignal, id = randomUUID()) =>
    fetchImpl(peer.url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { ...peer.fixed, accept },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
}

async function taskSnapshot(
  rpc: ReturnType<typeof rpcFor>,
  version: '1.0' | '0.3',
  taskId: string,
  contextId: string | undefined,
  signal: AbortSignal,
): Promise<Json | undefined> {
  const requestId = randomUUID();
  const readSignal = AbortSignal.any([signal, AbortSignal.timeout(A2A_LOOKUP_MS)]);
  try {
    const response = await rpc(
      version === '1.0' ? 'GetTask' : 'tasks/get',
      { id: taskId },
      'application/json',
      readSignal,
      requestId,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const envelope = matchingA2AReply(
      JSON.parse(
        await readResponseText(response, readSignal, {
          maxBytes: MAX_STREAM_BYTES,
          limitCode: 'adapter_output_limit',
        }),
      ),
      requestId,
    );
    if (!Object.hasOwn(envelope, 'result')) return undefined;
    const task = record(envelope.result);
    const receivedContext = exactA2APeerId(task.contextId);
    return task.id === taskId && (!contextId || receivedContext === contextId) ? task : undefined;
  } catch {
    return undefined;
  }
}

function snapshotText(task: Json) {
  const artifacts = Array.isArray(task.artifacts)
    ? task.artifacts.map((artifact) => partsText(record(artifact).parts)).join('')
    : '';
  return artifacts || partsText(record(record(task.status).message).parts);
}

export async function lookupA2ATask(
  config: WorkerConfig,
  receipt: A2ATaskReceipt,
  signal: AbortSignal,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<A2ATaskObservation> {
  checkAbort(signal);
  const unavailable = () =>
    new Fault(
      'a2a_receipt_unavailable',
      'The original A2A peer or credential is no longer configured.',
      409,
    );
  const adapter = config.adapters[receipt.adapter];
  if (!adapter?.enabled || adapter.transport !== 'a2a') throw unavailable();
  let peer;
  try {
    peer = configuredPeer(adapter);
  } catch {
    throw unavailable();
  }
  if (receipt.peer !== peer.peer) throw unavailable();
  const task = await taskSnapshot(
    rpcFor(peer, fetchImpl),
    peer.version,
    receipt.taskId,
    receipt.contextId,
    signal,
  );
  checkAbort(signal);
  const state = task && stateName(record(task.status).state);
  const text = task && state === 'completed' ? snapshotText(task) : '';
  const result = a2aTaskObservation.safeParse({
    state,
    ...(text && text.length <= MAX_TEXT ? { text } : {}),
  });
  if (!result.success)
    throw new Fault(
      'a2a_recovery_unconfirmed',
      'The peer did not confirm the original A2A task outcome.',
      502,
    );
  return result.data;
}

export async function runA2A(
  agent: AgentDefinition,
  config: WorkerConfig,
  input: string,
  signal: AbortSignal,
  emit: Emit,
  state?: Record<string, unknown>,
  fetchImpl: FetchLike = globalThis.fetch,
  remember?: (data: A2AReceiptObservation) => Promise<void>,
): Promise<NativeResult> {
  const name = agent.engine.startsWith('adapter/') ? agent.engine.slice('adapter/'.length) : '';
  const adapter = config.adapters[name];
  if (!adapter?.enabled)
    throw new Fault('adapter_disabled', 'The named owner-installed adapter is not enabled.', 503);
  if (adapter.transport !== 'a2a')
    throw new Fault('invalid_engine', 'This adapter does not use the A2A transport.');
  checkAbort(signal);
  const peer = configuredPeer(adapter);
  const { version } = peer;
  const v1 = version === '1.0';
  const streaming = adapter.streaming !== false;
  let contextId = exactA2APeerId(state?.contextId);
  // Only an unfinished task (the agent asked for input) is continued; otherwise a new task
  // starts in the same context.
  let taskId = state?.state === 'input-required' ? exactA2APeerId(state.taskId) : undefined;
  const continuingTask = taskId !== undefined;
  const sendId = randomUUID();
  let observedTask: string | undefined;
  let observedContext = continuingTask ? contextId : undefined;
  let acknowledged: A2ATaskReceipt | undefined;
  let sendAttempted = false;
  let outcomeConfirmed = false;
  let peerFinished = false;
  const prompt = agent.instructions ? `${agent.instructions}\n\n${input}` : input;
  const controller = new AbortController();
  const rpc = rpcFor(peer, fetchImpl);
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  let text = '';
  let finalState: string | undefined;
  let question = '';
  const progress = (data: Json) =>
    emit({ type: 'progress', data: { native: 'a2a', adapter: name, ...data } });
  const append = async (delta: string) => {
    if (!delta) return;
    if (text.length + delta.length > MAX_TEXT)
      throw new Fault('output_too_large', 'Agent output exceeds limit.', 413);
    text += delta;
    await emit({ type: 'text', data: { delta } });
  };
  const status = async (value: Json | undefined, current: string, final: boolean) => {
    const said = partsText(record(value?.message).parts);
    if (TURN_END.has(current)) {
      if (!observedTask)
        throw invalidA2AReply('A2A terminal status has no confirmed task identity.');
      finalState = current;
      question = said;
    } else {
      await progress({
        event: 'status',
        state: current,
        ...(said ? { title: said.slice(0, 240) } : {}),
      });
      if (final) finalState ??= current;
    }
  };
  const handle = async (raw: unknown) => {
    const message = matchingA2AReply(raw, sendId);
    if (Object.hasOwn(message, 'error')) {
      const error = record(message.error);
      if (!Number.isInteger(error.code) || typeof error.message !== 'string')
        throw invalidA2AReply('A2A agent returned an invalid JSON-RPC error.');
      throw new Fault(
        'adapter_failed',
        `A2A agent returned an error (${String(error.code)}): ${redact(error.message).slice(0, 500)}`,
        502,
      );
    }
    const event = eventOf(record(message.result));
    if (!event) throw new Fault('invalid_protocol', 'A2A agent returned an unknown result.', 502);
    const value = event.value;
    const seenId = exactA2APeerId(event.type === 'task' ? value.id : value.taskId);
    const seenContext = exactA2APeerId(value.contextId);
    if (event.type === 'task' && !seenId)
      throw invalidA2AReply('A2A task reply did not identify its task.');
    if (
      (taskId && seenId && taskId !== seenId) ||
      (observedContext && seenContext && observedContext !== seenContext)
    ) {
      if (remember && acknowledged) await remember({ receipt: acknowledged, invalidated: true });
      throw invalidA2AReply('A2A reply changed the task or context within the same request.');
    }
    observedContext ??= seenContext;
    contextId = observedContext ?? contextId;
    const taskStatus =
      event.type === 'task' || event.type === 'status' ? record(value.status) : undefined;
    const current = stateName(taskStatus?.state) ?? 'unknown';
    if (event.type !== 'message') {
      observedTask ??= seenId;
      taskId ??= seenId;
      // Remember the peer's terminal state before a local receipt/output callback can abort.
      if (observedTask && FINISHED_TASK.has(current)) peerFinished = true;
      if (remember && !continuingTask && !acknowledged && seenId && seenContext) {
        const proof = a2aTaskReceipt.safeParse({
          adapter: name,
          taskId: seenId,
          contextId: seenContext,
          peer: peer.peer,
        });
        if (proof.success) {
          await remember({ receipt: proof.data });
          acknowledged = proof.data;
        }
      }
    }
    if (event.type === 'message') {
      const role = typeof value.role === 'string' ? value.role.toLowerCase() : '';
      if (observedTask || (role !== 'agent' && role !== 'role_agent'))
        throw invalidA2AReply('A2A direct reply was not a standalone agent message.');
      await append(partsText(value.parts));
      finalState ??= 'completed';
    } else if (event.type === 'task') {
      if (!text)
        for (const artifact of Array.isArray(value.artifacts) ? value.artifacts : [])
          await append(partsText(record(artifact).parts));
      await status(taskStatus, current, false);
    } else if (event.type === 'artifact') {
      if (!observedTask) throw invalidA2AReply('A2A artifact has no confirmed task identity.');
      await append(partsText(record(value.artifact).parts));
    } else {
      await status(taskStatus, current, event.final);
    }
  };
  const readBack = async (): Promise<boolean> => {
    // An inherited task ID cannot by itself prove delivery of this continuation.
    if (continuingTask || !observedTask) return false;
    const recovered = await taskSnapshot(rpc, version, observedTask, contextId, controller.signal);
    const taskStatus = record(recovered?.status);
    const current = stateName(taskStatus.state);
    if (current && FINISHED_TASK.has(current)) peerFinished = true;
    checkAbort(signal);
    if (!recovered || !current || !TURN_END.has(current)) return false;
    const completeText = snapshotText(recovered);
    if (current === 'completed' || current === 'input-required' || current === 'auth-required') {
      // Already delivered bytes are immutable. Never concatenate an unrelated or reordered snapshot.
      if (!completeText.startsWith(text) || completeText.length > MAX_TEXT) return false;
      await append(completeText.slice(text.length));
    }
    contextId = exactA2APeerId(recovered.contextId) ?? contextId;
    await status(taskStatus, current, true);
    return true;
  };
  try {
    const message = {
      ...(v1 ? {} : { kind: 'message' }),
      role: v1 ? 'ROLE_USER' : 'user',
      messageId: randomUUID(),
      parts: [v1 ? { text: prompt } : { kind: 'text', text: prompt }],
      ...(contextId ? { contextId } : {}),
      ...(taskId ? { taskId } : {}),
    };
    const outputModes = ['text/plain', 'text/markdown'];
    const params = {
      message,
      // 1.0 waits for a terminal or interrupted state unless `returnImmediately` is set.
      configuration: v1
        ? { acceptedOutputModes: outputModes }
        : { acceptedOutputModes: outputModes, blocking: true },
    };
    const method = streaming
      ? v1
        ? 'SendStreamingMessage'
        : 'message/stream'
      : v1
        ? 'SendMessage'
        : 'message/send';
    checkAbort(signal);
    sendAttempted = true;
    const response = await rpc(
      method,
      params,
      streaming ? 'text/event-stream' : 'application/json',
      controller.signal,
      sendId,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Fault(
        response.status === 401 || response.status === 403
          ? 'adapter_auth_required'
          : 'adapter_failed',
        `A2A agent returned HTTP ${response.status}.`,
        response.status === 401 || response.status === 403 ? 503 : 502,
      );
    }
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream') && response.body) {
      const events = readSseStream(response, controller.signal, {
        maxBytes: MAX_STREAM_BYTES,
        limitCode: 'adapter_output_limit',
      });
      try {
        while (!finalState) {
          let next;
          try {
            next = await events.next();
          } catch (error) {
            // A fetch body read can fail after dispatch. Do not confuse this with an event sink failure.
            if (error instanceof TypeError && observedTask && !signal.aborted) break;
            throw error;
          }
          if (next.done) break;
          let parsed: unknown;
          try {
            parsed = JSON.parse(next.value.data);
          } catch {
            throw new Fault('invalid_protocol', 'A2A stream contained invalid JSON.', 502);
          }
          await handle(parsed);
        }
      } finally {
        await events.return(undefined);
      }
    } else {
      const raw = await readResponseText(response, controller.signal, {
        maxBytes: MAX_STREAM_BYTES,
        limitCode: 'adapter_output_limit',
      });
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Fault('invalid_protocol', 'A2A agent returned invalid JSON.', 502);
      }
      await handle(parsed);
    }
    checkAbort(signal);
    // A stream marked final in a non-terminal state (or `unknown`) is not a completed turn.
    if ((!finalState || !TURN_END.has(finalState)) && !(await readBack())) {
      checkAbort(signal);
      throw new Fault(
        'native_incomplete',
        'A2A agent ended without a confirmed task outcome.',
        502,
        true,
      );
    }
    if ((finalState === 'input-required' || finalState === 'auth-required') && !text) {
      await append(question);
      checkAbort(signal);
    }
    outcomeConfirmed = true;
    if (finalState === 'failed' || finalState === 'rejected')
      throw new Fault(
        'adapter_incomplete',
        `A2A task ${finalState}${question ? `: ${redact(question).slice(0, 500)}` : '.'}`,
        502,
      );
    if (finalState === 'canceled')
      throw new Fault('native_incomplete', 'A2A agent canceled the task.', 502);
    // input-required / auth-required end this turn with the agent's question as the answer;
    // replying with previous_response_id continues the same task.
    return {
      text,
      nativeState: {
        transport: 'a2a',
        adapter: name,
        protocolVersion: version,
        ...(contextId ? { contextId } : {}),
        ...(taskId ? { taskId } : {}),
        state: finalState,
      },
      usage: null,
    };
  } catch (error) {
    if (signal.aborted) {
      if (sendAttempted && taskId && !peerFinished)
        await rpc(
          v1 ? 'CancelTask' : 'tasks/cancel',
          { id: taskId },
          'application/json',
          AbortSignal.timeout(5_000),
        ).catch(() => {});
      throw new Fault('cancelled', 'A2A task cancelled.', 409, sendAttempted && !outcomeConfirmed);
    }
    const fault = faultOf(error);
    // An error response can arrive after the peer has already applied the request.
    if (sendAttempted && !outcomeConfirmed) fault.uncertain = true;
    throw fault;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/**
 * Owner-requested discovery of the remote agent card. Tries the well-known path (the same in
 * 0.3 and 1.0) and the older one. No message is sent and no task is created.
 */
export async function probeA2A(adapter: A2AAdapterConfig, fetchImpl: FetchLike = globalThis.fetch) {
  validateEndpoint(adapter.url);
  for (const wellKnown of ['/.well-known/agent-card.json', '/.well-known/agent.json']) {
    const signal = AbortSignal.timeout(10_000);
    const response = await fetchImpl(new URL(wellKnown, adapter.url), {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: headers(adapter, 'application/json', adapter.protocolVersion ?? '1.0'),
    }).catch(() => undefined);
    if (!response?.ok) {
      await response?.body?.cancel().catch(() => {});
      continue;
    }
    const raw = await readResponseText(response, signal, {
      maxBytes: MAX_STREAM_BYTES,
      limitCode: 'adapter_output_limit',
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Fault('invalid_protocol', 'A2A agent card contains invalid JSON.', 502);
    }
    const card = record(parsed);
    if (typeof card.name !== 'string' || !card.name.trim())
      throw new Fault('invalid_protocol', 'A2A agent card requires an agent name.', 502);
    const capabilities = record(card.capabilities);
    // 1.0 lists interfaces with their binding and version; 0.3 has one top-level version.
    const interfaces = (Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : [])
      .slice(0, 20)
      .map(record);
    const versions = [
      ...new Set(
        [card.protocolVersion, ...interfaces.map((i) => i.protocolVersion)]
          .map((v) => bounded(v, 20))
          .filter((v): v is string => !!v),
      ),
    ];
    return {
      status: 'passed' as const,
      card_path: wellKnown,
      agent:
        typeof card.name === 'string'
          ? { name: card.name.slice(0, 120), version: bounded(card.version, 80) }
          : null,
      protocol_version: versions[0] ?? null,
      protocol_versions: versions,
      bindings: [
        ...new Set(
          interfaces.map((i) => bounded(i.protocolBinding, 40)).filter((v): v is string => !!v),
        ),
      ],
      streaming: capabilities.streaming === true,
      skills: Array.isArray(card.skills) ? card.skills.length : 0,
      model_called: false,
    };
  }
  throw new Fault('adapter_failed', 'No A2A agent card was found at the well-known paths.', 502);
}
