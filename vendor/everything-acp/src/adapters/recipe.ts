import { randomUUID } from 'node:crypto';
import type { ManifestOf } from '../manifest.js';
import type { RecipeRequest } from '../recipe-schema.js';
import type { AdapterSession, SessionContext, Turn } from '../types.js';
import { AdapterError, abortable, delay, throwIfAborted } from '../types.js';
import { CommandRunner, textChunks } from '../process.js';
import { renderTemplate, select, interpolate, parseProtocolJson } from '../syntax.js';
export { renderTemplate, select } from '../syntax.js';

const transientStatuses = new Set([408, 429, 502, 503, 504]);
const transientNetworkCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const maxPollRetries = 2, maxPollBackoffMs = 5000;
interface PollBudget { retries: number; intervalMs: number }
class PollStatusError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null) { super(`HTTP ${status}`); }
}
const unknownJob = (reason: string) => new AdapterError('recipe_job_unknown',
  `The job was submitted, but its final state is unknown (${reason}). The submission was not retried.`);

function retryAfterMs(header: string | null): number {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const time = Date.parse(header);
  return Number.isFinite(time) ? Math.max(0, time - Date.now()) : 0;
}

async function readPoll<T>(read: () => Promise<T>, budget: PollBudget, signal: AbortSignal): Promise<T> {
  while (true) {
    throwIfAborted(signal);
    try { return await read(); }
    catch (error) {
      throwIfAborted(signal);
      const networkCode = error instanceof TypeError ? (error.cause as NodeJS.ErrnoException | undefined)?.code : undefined;
      if (!(error instanceof PollStatusError) && !transientNetworkCodes.has(networkCode ?? '')) {
        if (error instanceof TypeError) throw unknownJob('status lookup could not be read');
        throw error;
      }
      const wait = Math.max(Math.max(50, budget.intervalMs) * 2 ** budget.retries, error instanceof PollStatusError ? retryAfterMs(error.retryAfter) : 0);
      if (budget.retries >= maxPollRetries || wait > maxPollBackoffMs) throw unknownJob(error instanceof PollStatusError ? `status lookup returned HTTP ${error.status}` : 'status lookup unavailable');
      budget.retries++;
      await delay(wait, signal);
    }
  }
}

async function jsonBody(response: Response, limit: number, allowEmpty: boolean): Promise<unknown> {
  let size = 0; const chunks: Uint8Array[] = [];
  if (!response.body) {
    if (allowEmpty) return null;
    throw new AdapterError('recipe_response', 'Backend returned no JSON body.');
  }
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) throw new AdapterError('output_limit', 'Recipe response exceeded maxOutputBytes.');
      chunks.push(value);
    }
    if (!size && allowEmpty) return null;
    return parseProtocolJson(Buffer.concat(chunks).toString('utf8'), 'recipe_response', limit);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function recipeSession(config: ManifestOf<'recipe'>, session: SessionContext): AdapterSession {
  const commands = new CommandRunner();
  const state: Record<string, unknown> = Object.create(null);
  let initialized = false, response: unknown = null;
  let lastTurn: Turn | undefined, closed = false;
  let cancelCleanup: Promise<unknown> | undefined;
  async function execute(step: RecipeRequest, turn: Turn, mode: 'result' | 'job' | 'cleanup' = 'result', signal = turn.signal, poll?: PollBudget): Promise<{ body: unknown; pending: boolean }> {
    throwIfAborted(signal);
    const context = { prompt: turn.text, task: turn.taskText ?? turn.text, history: turn.history,
      sessionId: session.id, state, response, peerResult: turn.peerResult ?? null, requestId: randomUUID() };
    const body = renderTemplate(step.body, context);
    if (config.transport.kind === 'http') {
      const transport = config.transport;
      const path = interpolate(step.path, context, step === config.poll?.request || step === config.cancel ? 'job' : true);
      const url = new URL(path, transport.baseUrl);
      if (url.origin !== new URL(transport.baseUrl).origin) throw new AdapterError('recipe_origin', 'Recipe requests must stay on their configured origin.');
      const headers: Record<string, string> = { ...transport.headers, 'Content-Type': 'application/json' };
      if (transport.auth) {
        const credential = process.env[transport.auth.env];
        if (!credential) throw new AdapterError('auth_required', `Set ${transport.auth.env} to authenticate this backend.`);
        headers[transport.auth.header] = transport.auth.prefix + credential;
      }
      const read = async () => {
        const result = await fetch(url, { method: step.method, headers, redirect: 'error', signal,
          ...(body !== undefined && step.method !== 'GET' ? { body: JSON.stringify(body) } : {}) });
        if (!result.ok) {
          await result.body?.cancel();
          if (poll && transientStatuses.has(result.status)) throw new PollStatusError(result.status, result.headers.get('retry-after'));
          if (poll) {
            if ([401,403].includes(result.status)) throw new AdapterError('auth_required', `Job was submitted, but its status lookup returned HTTP ${result.status}; final state unknown.`);
            throw unknownJob(`status lookup returned HTTP ${result.status}`);
          }
          throw new AdapterError([401, 403].includes(result.status) ? 'auth_required' : 'recipe_http', `Recipe backend returned HTTP ${result.status}.`);
        }
        const pending = result.status === 202;
        if (mode === 'cleanup' || (pending && mode !== 'job')) {
          await result.body?.cancel();
          if (mode !== 'cleanup') throw new AdapterError('recipe_job_pending', 'HTTP 202 accepted the request but did not complete it. Configure a job poll; the submission was not retried.');
          return { body: null, pending };
        }
        return { body: await jsonBody(result, config.maxOutputBytes, pending), pending };
      };
      return poll && step.method === 'GET' ? readPoll(read, poll, signal) : read();
    }
    const args = [...config.transport.args, ...step.args].map(arg => interpolate(arg, context));
    return commands.run(config.transport.command, args, session.cwd, config.transport.env, signal, async (child, done) => {
      child.stderr.resume(); child.stdin.on('error', () => {});
      child.stdin.end(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body));
      let output = '';
      for await (const text of textChunks(child.stdout, config.maxOutputBytes)) output += text;
      if (await done !== 0) throw new AdapterError('recipe_exit', 'Recipe backend process did not exit successfully.');
      return { body: parseProtocolJson(output, 'recipe_response', config.maxOutputBytes), pending: false };
    });
  }
  function bind(mapping: Record<string, string>) {
    for (const [name, path] of Object.entries(mapping)) {
      const value = select(response, path);
      if (value === undefined) throw new AdapterError('recipe_mapping', `Response is missing the ${name} state binding.`);
      state[name] = value;
    }
  }
  return {
    async run(turn) {
      if (closed) throw new AdapterError('session_lost', 'Recipe session is closed.');
      lastTurn = turn;
      let acknowledged = false;
      try {
        if (!initialized && config.open) { response = (await execute(config.open.request, turn)).body; bind(config.open.bind); }
        initialized = true;
        let step = await execute(config.request, turn, config.poll ? 'job' : 'result');
        response = step.body; bind(config.bind);
        acknowledged = true;
        if (config.poll) {
          const budget = { retries: 0, intervalMs: config.poll.intervalMs };
          let polled = false;
          while (true) {
            const status = select(response, config.poll.statusPath);
            if (typeof status === 'string' || typeof status === 'number' || typeof status === 'boolean') {
              if (config.poll.failed.includes(status)) {
                acknowledged = false;
                throw new AdapterError('recipe_job_failed', 'Backend job entered a failed state.');
              }
              if (!step.pending && config.poll.done.includes(status)) { acknowledged = false; break; }
            } else if (polled && !step.pending) throw new AdapterError('recipe_mapping', 'Backend poll status was missing or not a scalar.');
            await delay(config.poll.intervalMs, turn.signal);
            step = await execute(config.poll.request, turn, 'job', turn.signal, budget);
            response = step.body; polled = true;
          }
        }
        if (config.response.delegate) {
          const peer = select(response, config.response.delegate.peerPath);
          const prompt = select(response, config.response.delegate.promptPath);
          if (peer != null || prompt != null) {
            if (typeof peer !== 'string' || typeof prompt !== 'string' || !prompt.trim()) throw new AdapterError('recipe_mapping', 'Incomplete backend delegation request.');
            if (!turn.delegate) throw new AdapterError('peer_not_configured', 'Backend requested a peer task, but this wrapper has no configured links.');
            await turn.delegate({ id: randomUUID(), peer, prompt });
            return 'end_turn';
          }
        }
        const text = config.response.textPath === undefined ? undefined : select(response, config.response.textPath);
        if (text === undefined || text === null || (typeof text === 'string' && !text.trim())) throw new AdapterError('recipe_mapping', 'Backend response did not contain a mapped result.');
        await turn.emit(typeof text === 'string' ? text : JSON.stringify(text)); return 'end_turn';
      } catch (error) {
        // Until this submission is bound, session state may still name the previous job.
        const jobDeadline = acknowledged && config.poll && config.transport.kind === 'http' && turn.signal.aborted && turn.signal.reason?.name === 'TimeoutError';
        if (acknowledged && turn.signal.aborted && config.cancel) {
          cancelCleanup = execute(config.cancel, turn, 'cleanup', AbortSignal.timeout(5000)).catch(() => {});
          // Preserve prompt cancellation delivery to a healthy backend without letting
          // a stalled acknowledgement hold the deadline response for five seconds.
          if (jobDeadline) await abortable(cancelCleanup, AbortSignal.timeout(150)).catch(() => {});
          else await cancelCleanup;
        }
        if (jobDeadline) throw unknownJob('timeoutMs expired while monitoring the job');
        throw error;
      }
    },
    async close() {
      if (closed) return; closed = true;
      try {
        await cancelCleanup;
        await commands.close();
        if (initialized && config.close && lastTurn) await execute(config.close, lastTurn, 'cleanup', AbortSignal.timeout(5000));
      } finally { await commands.close(); }
    },
  };
}
