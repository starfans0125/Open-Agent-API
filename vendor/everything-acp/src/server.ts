import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import type { Manifest } from './manifest.js';
import type { AdapterSession, Message, Turn } from './types.js';
import { AdapterError, PERMISSION_OPTIONS, promptText, throwIfAborted } from './types.js';
import { createSession } from './adapters/index.js';
import { serveProxy } from './proxy.js';
import { enterTrace, linkedSession } from './links.js';
import { TRACE_KEY, RESULT_MODE_KEY, LINK_CAPABILITY_KEY } from './network/client.js';
import { RECEIPT_KEY, type TaskReceiptBook } from './network/receipts.js';
import { VERSION } from './version.js';
import { BoundedText } from './bounded-text.js';

export interface AgentOptions { workspaceRoot?: string; onCleanup?: (cleanup: Promise<void>) => void; receipts?: TaskReceiptBook }

// A desktop app is shared by all connections to this process, unlike a CLI session.
const desktopOwners = new Map<string, string>();

interface State {
  cwd: string;
  backend: AdapterSession;
  controller: AbortController;
  active?: Promise<acp.PromptResponse>;
  pending?: AbortController;
  history: Message[];
  authorized: boolean;
  interrupted: boolean;
  closing?: Promise<void>;
  receiptId?: string;
}

function protocolError(error: unknown): acp.RequestError {
  if (error instanceof acp.RequestError) return error;
  if (error instanceof AdapterError) {
    if (error.kind === 'auth_required') return acp.RequestError.authRequired({ kind: error.kind }, error.message);
    return new acp.RequestError(-32050, error.message, { kind: error.kind });
  }
  return new acp.RequestError(-32603, 'Adapter failed. Check its configuration and installed dependencies.');
}

export function createWrappingAgent(config: Exclude<Manifest, { type: 'acp' }>, options: AgentOptions = {}): acp.AgentApp {
  const sessions = new Map<string, State>();
  const app = acp.agent({ name: config.id });
  let connectionSignal: AbortSignal | undefined;
  function closeSession(id: string, session: State) {
    return session.closing ??= (async () => {
      session.controller.abort(); session.pending?.abort();
      try {
        let receiptError: unknown;
        try { if (session.receiptId) options.receipts?.finish(session.receiptId); } catch (error) { receiptError = error; }
        await session.active?.catch(() => {});
        await session.backend.close();
        if (receiptError) throw protocolError(receiptError);
      } finally {
        sessions.delete(id);
        if (config.type === 'desktop' && desktopOwners.get(config.bundleId) === id) desktopOwners.delete(config.bundleId);
      }
    })();
  }
  app.onConnect(connection => {
    if (connectionSignal) throw new Error('Create a separate wrapper instance for each ACP connection.');
    connectionSignal = connection.signal;
    connection.signal.addEventListener('abort', () => {
      const cleanups = Array.from(sessions, ([id, session]) => closeSession(id, session));
      const cleanup = Promise.allSettled(cleanups).then(() => {});
      options.onCleanup?.(cleanup);
    }, { once: true });
  });
  app.onRequest('initialize', async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: config.id, title: config.name, version: VERSION },
    agentCapabilities: { loadSession: false, sessionCapabilities: { close: {} }, promptCapabilities: { embeddedContext: true },
      ...(config.links || options.receipts ? { _meta: {
        ...(config.links ? { [LINK_CAPABILITY_KEY]: { passthrough: true } } : {}),
        ...(options.receipts ? { [RECEIPT_KEY]: 1 } : {}),
      } } : {}),
    },
    authMethods: [],
  }));
  app.onRequest('session/new', async ({ params, signal }) => {
    if (config.status === 'draft') throw new acp.RequestError(-32050, 'Adapter is a draft. Complete its manifest and run verify first.');
    const cwd = options.workspaceRoot ?? params.cwd;
    if (!isAbsolute(cwd)) throw acp.RequestError.invalidParams(undefined, 'cwd must be absolute.');
    if (!await stat(cwd).then(s => s.isDirectory()).catch(() => false)) throw acp.RequestError.invalidParams(undefined, 'cwd must be an existing directory.');
    if (params.mcpServers.length) throw acp.RequestError.invalidParams(undefined, 'This adapter does not forward MCP servers. Pass an empty list.');
    if (params.additionalDirectories?.length) throw acp.RequestError.invalidParams(undefined, 'Additional directories are not supported.');
    throwIfAborted(signal);
    if (connectionSignal) throwIfAborted(connectionSignal);
    if (config.type === 'desktop' && desktopOwners.has(config.bundleId)) throw new acp.RequestError(-32050, 'This desktop target already has an active session in this host. Close it before creating another.');
    if (sessions.size >= 32) throw new acp.RequestError(-32050, 'Close unused sessions before creating more (limit: 32).');
    let receiptId: string | undefined;
    if (params._meta?.[RECEIPT_KEY] !== undefined) {
      if (!options.receipts || params._meta[RECEIPT_KEY] !== 1) throw acp.RequestError.invalidParams(undefined, 'Task receipts v1 are not available for this request.');
      try { receiptId = options.receipts.reserve(); } catch (error) { throw protocolError(error); }
    }
    const id = randomUUID(), controller = new AbortController();
    if (config.type === 'desktop') desktopOwners.set(config.bundleId, id);
    // Loading a custom module executes trusted code; defer it until the client grants access.
    let backend: AdapterSession | undefined;
    const getBackend = async () => {
      if (!backend) {
        const adapter = await createSession(config, { id, cwd, signal: controller.signal });
        const textLinks = config.links?.mode === 'text' || (config.links?.mode === 'auto' && !['recipe', 'module'].includes(config.type));
        backend = config.links ? linkedSession(adapter, config.links, config.maxOutputBytes, config.maxHistoryBytes, textLinks) : adapter;
      }
      return backend;
    };
    let cleanup: Promise<void> | undefined;
    sessions.set(id, { cwd, controller, history: [], authorized: false, interrupted: false, ...(receiptId ? { receiptId } : {}),
      backend: {
        run: async turn => {
          const adapter = await getBackend(); throwIfAborted(turn.signal);
          if (receiptId) options.receipts!.dispatch(receiptId);
          const task = adapter.run(turn);
          if (receiptId) options.receipts!.confirmDispatch(receiptId);
          return task;
        },
        close: () => cleanup ??= (async () => { await backend?.close(); })(),
      } });
    return { sessionId: id, ...(receiptId ? { _meta: { [RECEIPT_KEY]: receiptId } } : {}) };
  });
  app.onRequest('session/prompt', ctx => {
    const state = sessions.get(ctx.params.sessionId);
    if (!state || state.closing) throw acp.RequestError.sessionNotFound(ctx.params.sessionId);
    if (state.active) throw new acp.RequestError(-32050, 'A turn is already running in this session.');
    if (state.interrupted) throw new acp.RequestError(-32050, 'This session was interrupted. Create a new session; no automatic replay was attempted.');
    const receipt = state.receiptId;
    if (receipt) {
      try { options.receipts!.accept(receipt); } catch (error) { throw protocolError(error); }
    }
    const run = async (): Promise<acp.PromptResponse> => {
      const pending = new AbortController(); state.pending = pending;
      const deadline = AbortSignal.timeout(config.timeoutMs);
      const signal = AbortSignal.any([pending.signal, state.controller.signal, ctx.signal, deadline]);
      const answer = new BoundedText(config.maxOutputBytes);
      let started = false;
      try {
        const text = promptText(ctx.params.prompt);
        const trace = enterTrace(config.id, ctx.params._meta?.[TRACE_KEY], config.links?.maxHops ?? 8);
        const resultMode = ctx.params._meta?.[RESULT_MODE_KEY];
        if (resultMode !== undefined && (resultMode !== 'passthrough' || !config.links)) throw acp.RequestError.invalidParams(undefined, 'Exact peer-result delivery requires passthrough mode and configured links.');
        const inputBytes = Buffer.byteLength(JSON.stringify([...state.history, { role: 'user', content: text }]));
        if (inputBytes > config.maxHistoryBytes) throw new AdapterError('context_limit', 'Conversation exceeds maxHistoryBytes. Create a new session; history was not silently truncated.');
        if (!text.trim()) throw acp.RequestError.invalidParams(undefined, 'A non-empty prompt is required.');
        const permission: Turn['permission'] = async (toolCall, options = PERMISSION_OPTIONS.filter(option => option.kind !== 'allow_always')) => {
          throwIfAborted(signal);
          const response = await ctx.client.request('session/request_permission', { sessionId: ctx.params.sessionId, toolCall, options }, { cancellationSignal: signal, stopWaitingOnCancel: true });
          if (response.outcome.outcome === 'selected') {
            const selected = response.outcome.optionId;
            if (!options.some(option => option.optionId === selected)) return { outcome: { outcome: 'cancelled' } };
          }
          return response;
        };
        if (!state.authorized) {
          const resource = config.type === 'recipe' ? (config.transport.kind === 'http' ? new URL(config.transport.baseUrl).origin : config.transport.command)
            : config.type === 'http' || config.type === 'browser' ? new URL(config.url).origin
            : config.type === 'desktop' ? config.bundleId : config.type === 'module' ? config.module : config.command;
          const decision = await permission({ toolCallId: `launch-${ctx.params.sessionId}`, kind: 'other', status: 'pending',
            title: `Use ${config.name} in ${state.cwd}`, rawInput: { adapter: config.type, target: resource, cwd: state.cwd } }, PERMISSION_OPTIONS);
          if (decision.outcome.outcome !== 'selected' || !['allow-once', 'allow-session'].includes(decision.outcome.optionId)) {
            return { stopReason: 'refusal' };
          }
          state.authorized = decision.outcome.optionId === 'allow-session';
        }
        throwIfAborted(signal);
        started = true;
        const stopReason = await state.backend.run({ prompt: ctx.params.prompt, text, history: state.history, signal, permission, trace,
          ...(resultMode === 'passthrough' ? { resultMode } : {}),
          emit: async chunk => {
            throwIfAborted(signal);
            if (!answer.append(chunk)) throw new AdapterError('output_limit', 'Response exceeded maxOutputBytes.');
            await ctx.client.notify('session/update', { sessionId: ctx.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } } });
          },
          update: update => ctx.client.notify('session/update', { sessionId: ctx.params.sessionId, update }),
        });
        if (!['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(stopReason)) throw new AdapterError('invalid_output', 'Adapter returned an invalid stop reason.');
        if (stopReason === 'cancelled' || signal.aborted) {
          state.interrupted = true;
          if (deadline.aborted && !pending.signal.aborted) throw new AdapterError('timeout', 'Turn exceeded timeoutMs. Outcome may be incomplete; it was not retried.');
          return { stopReason: 'cancelled' };
        }
        if (stopReason === 'end_turn') state.history.push({ role: 'user', content: text }, { role: 'assistant', content: answer.text });
        return { stopReason };
      } catch (error) {
        if (receipt) {
          try { options.receipts!.finish(receipt, undefined, error instanceof AdapterError && error.kind === 'recipe_job_failed'); }
          catch { /* Preserve the original failure and still release the adapter. */ }
        }
        if (started) {
          state.interrupted = true;
          const cleanup = state.backend.close().catch(() => {});
          // Let the cancellation response return; close/disconnect still joins this cleanup.
          const separateCleanup = config.type === 'command' || (config.type === 'recipe' &&
            (config.transport.kind === 'command' || (deadline.aborted && error instanceof AdapterError && error.kind === 'recipe_job_unknown')));
          if (!signal.aborted || !separateCleanup) await cleanup;
        }
        if (signal.aborted) {
          state.interrupted = true;
          if (deadline.aborted && !pending.signal.aborted) throw protocolError(error instanceof AdapterError && error.kind === 'recipe_job_unknown'
            ? error : new AdapterError('timeout', 'Turn exceeded timeoutMs. Outcome may be incomplete; it was not retried.'));
          return { stopReason: 'cancelled' };
        }
        throw protocolError(error);
      } finally { delete state.pending; }
    };
    const task = run().then(response => {
      try { if (receipt) options.receipts!.finish(receipt, response.stopReason); } catch (error) { throw protocolError(error); }
      return response;
    });
    state.active = task;
    return task.finally(() => { delete state.active; });
  });
  app.onNotification('session/cancel', ({ params }) => { sessions.get(params.sessionId)?.pending?.abort(); });
  app.onRequest('session/close', async ({ params }) => {
    const state = sessions.get(params.sessionId);
    if (state) await closeSession(params.sessionId, state);
    return {};
  });
  return app;
}

export async function serve(config: Manifest): Promise<void> {
  const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
  if (config.type === 'acp') { await serveProxy(config, stream); return; }
  let cleanup: Promise<void> | undefined;
  const connection = createWrappingAgent(config, { onCleanup: pending => { cleanup = pending; } }).connect(stream);
  const close = () => connection.close();
  process.once('SIGTERM', close); process.once('SIGINT', close);
  try { await connection.closed; }
  finally { process.off('SIGTERM', close); process.off('SIGINT', close); await cleanup; }
}
