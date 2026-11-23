import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { StopReason } from '@agentclientprotocol/sdk';
import type { ManifestOf } from '../manifest.js';
import type { AdapterSession, SessionContext, Turn } from '../types.js';
import { AdapterError, abortable, throwIfAborted } from '../types.js';
import { launchForeground, completed, terminate } from '../process.js';
import { renderTemplate, select, parseProtocolJson } from '../syntax.js';

type Match = Record<string, string | number | boolean | null>;
const matches = (value: unknown, match: Match) => Object.entries(match).every(([path, expected]) => select(value, path) === expected);

export async function* jsonlRecords(stream: Readable, limit: number): AsyncGenerator<{ value: unknown; bytes: number }> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '', bytes = 0, endsCR = false;
  const decode = (chunk?: Uint8Array) => {
    try { return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true }); }
    catch { throw new AdapterError('invalid_encoding', 'Native JSONL requires valid UTF-8.'); }
  };
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let start = 0; start < buffer.length;) {
      const lf = buffer.indexOf(10, start);
      const end = lf < 0 ? buffer.length : lf + 1;
      const decoded = decode(buffer.subarray(start, end));
      const part = lf < 0 ? decoded : decoded.slice(0, -1);
      if (part) { pending += part; bytes += Buffer.byteLength(part); endsCR = part.endsWith('\r'); }
      // A trailing CR can still be the first byte of the CRLF delimiter.
      const recordBytes = bytes - (endsCR ? 1 : 0);
      if (recordBytes > limit) throw new AdapterError('output_limit', 'Native JSONL record exceeds maxOutputBytes.');
      if (lf >= 0) {
        const line = endsCR ? pending.slice(0, -1) : pending;
        if (line.trim()) yield { value: parseProtocolJson(line, 'native_json', limit), bytes: recordBytes };
        pending = ''; bytes = 0; endsCR = false;
      }
      start = end;
    }
  }
  pending += decode();
  if (pending.trim()) throw new AdapterError('truncated_output', 'Native JSONL stream ended with an unterminated record.');
}

interface Active {
  turn: Turn;
  started: boolean;
  bytes: number;
  text: boolean;
  stopReason?: StopReason;
  tools: Map<string, string>;
  seenTools: Set<string>;
  resolve(reason: StopReason): void;
  reject(error: unknown): void;
}

export function jsonlSession(config: ManifestOf<'jsonl'>, session: SessionContext): AdapterSession {
  let child: ChildProcessWithoutNullStreams | undefined, done: Promise<number | null> | undefined;
  let active: Active | undefined;
  let closed = false, startup: Promise<void> | undefined, closing: Promise<void> | undefined;
  let ready: { resolve(): void; reject(error: unknown): void } | undefined;
  let idleBytes = 0;
  let toolSequence = 0;

  function context(turn?: Turn): Record<string, unknown> {
    return { prompt: turn?.text ?? '', task: turn?.taskText ?? turn?.text ?? '', history: turn?.history ?? [],
      sessionId: session.id, state: {}, response: null, peerResult: turn?.peerResult ?? null, requestId: randomUUID() };
  }
  async function send(template: unknown, turn?: Turn) {
    if (!child || child.stdin.destroyed) throw new AdapterError('session_lost', 'Native JSONL process is not writable.');
    const message = renderTemplate(template, context(turn));
    await new Promise<void>((resolve, reject) => child!.stdin.write(JSON.stringify(message) + '\n', error => error ? reject(error) : resolve()));
  }
  async function interruptTools(current: Active, reason: string) {
    const ids = [...current.tools.values()]; current.tools.clear();
    for (const id of ids) await current.turn.update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed',
      _meta: { 'everythingacp.interrupted': reason } });
  }
  async function fail(error: unknown) {
    ready?.reject(error); ready = undefined;
    const current = active; active = undefined;
    if (!current) return;
    await interruptTools(current, error instanceof AdapterError ? error.kind : 'native_error').catch(() => {});
    current.reject(error);
  }
  async function finish(reason: StopReason, retire = false) {
    const current = active; active = undefined;
    if (!current) { if (retire) await close(); return; }
    const incomplete = reason === 'end_turn' && current.tools.size > 0;
    try {
      await interruptTools(current, incomplete ? 'incomplete_tools' : reason);
      if (incomplete) throw new AdapterError('incomplete_tools', 'Native protocol completed while tools were still running.');
      if (reason === 'end_turn' && !current.text) throw new AdapterError('empty_output', 'Native protocol completed without an assistant response.');
      if (retire) await close();
      current.resolve(reason);
    } catch (error) { current.reject(error); }
  }
  async function handle(value: unknown, bytes: number) {
    if (closed) return;
    for (const rule of config.events.error) if (matches(value, rule.match)) throw new AdapterError('native_error', rule.message);
    if (ready && config.initialize && matches(value, config.initialize.ready)) { ready.resolve(); ready = undefined; }
    if (!active) {
      idleBytes += bytes;
      if (idleBytes > config.maxOutputBytes) throw new AdapterError('output_limit', 'Native protocol produced excessive unsolicited output.');
      return;
    }
    const current = active;
    current.bytes += bytes;
    if (current.bytes > config.maxOutputBytes) throw new AdapterError('output_limit', 'Native protocol turn exceeds maxOutputBytes.');
    if (config.events.start && matches(value, config.events.start)) current.started = true;
    if (!current.started) return;
    for (const rule of config.events.stop) if (matches(value, rule.match)) current.stopReason = rule.stopReason;
    for (const rule of config.events.halt) {
      if (!matches(value, rule.match)) continue;
      if (config.cancel) void send(config.cancel, current.turn).catch(() => {});
      await finish(rule.stopReason, true);
      return;
    }
    for (const rule of config.events.text) {
      if (!matches(value, rule.match)) continue;
      const text = select(value, rule.path);
      if (typeof text !== 'string') throw new AdapterError('native_mapping', 'A native text event did not contain its mapped string.');
      if (text) { await current.turn.emit(text); current.text = true; }
      if (active !== current) return;
    }
    const start = config.events.toolStart;
    if (start && matches(value, start.match)) {
      const id = select(value, start.idPath), name = select(value, start.namePath);
      if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) throw new AdapterError('native_mapping', 'Native tool event lacks its ID or name.');
      if (current.seenTools.has(id)) throw new AdapterError('native_mapping', 'Native protocol reused a tool ID within one turn.');
      const mappedId = `native-${++toolSequence}`;
      current.seenTools.add(id); current.tools.set(id, mappedId);
      await current.turn.update({ sessionUpdate: 'tool_call', toolCallId: mappedId, title: name, kind: 'other', status: 'in_progress',
        _meta: { 'everythingacp.nativeToolCallId': id },
        ...(start.inputPath ? { rawInput: select(value, start.inputPath) } : {}) });
      if (active !== current) return;
    }
    const end = config.events.toolEnd;
    if (end && matches(value, end.match)) {
      const id = select(value, end.idPath);
      if (typeof id !== 'string' || !current.tools.has(id)) throw new AdapterError('native_mapping', 'Native tool completion has no matching start.');
      const mappedId = current.tools.get(id)!;
      current.tools.delete(id);
      await current.turn.update({ sessionUpdate: 'tool_call_update', toolCallId: mappedId,
        status: end.errorPath && select(value, end.errorPath) === true ? 'failed' : 'completed',
        ...(end.outputPath ? { rawOutput: select(value, end.outputPath) } : {}) });
      if (active !== current) return;
    }
    for (const rule of config.events.done) if (matches(value, rule.match)) { await finish(rule.stopReason === 'end_turn' ? current.stopReason ?? rule.stopReason : rule.stopReason); break; }
  }
  async function close() {
    return closing ??= (async () => {
      closed = true;
      await fail(new AdapterError('session_lost', 'Native JSONL session closed.'));
      if (child && done) {
        child.stdin.end();
        // A terminal event can be handled inside the stdout iterator; waiting for
        // child close there without releasing the reader would deadlock cleanup.
        child.stdout.destroy();
        await terminate(child, done);
      }
    })();
  }
  async function start(turn: Turn) {
    if (startup) return startup;
    startup = (async () => {
      throwIfAborted(turn.signal);
      child = launchForeground(config.command, config.args, session.cwd, config.env);
      done = completed(child); child.stderr.resume(); child.stdin.on('error', () => {});
      const boot = config.initialize ? new Promise<void>((resolve, reject) => { ready = { resolve, reject }; }) : Promise.resolve();
      void boot.catch(() => {});
      void (async () => {
        try {
          for await (const record of jsonlRecords(child!.stdout, config.maxOutputBytes)) await handle(record.value, record.bytes);
          if (!closed) throw new AdapterError('unexpected_exit', 'Native JSONL process exited before its session was closed.');
        } catch (error) { await fail(error); await close().catch(() => {}); }
      })();
      if (config.initialize) await send(config.initialize.message);
      await abortable(boot, turn.signal);
    })();
    return startup;
  }
  return {
    async run(turn) {
      if (closed) throw new AdapterError('session_lost', 'Create a new native JSONL session after interruption.');
      const abort = () => {
        if (config.cancel) void send(config.cancel, turn).catch(() => {});
        void finish('cancelled', true).catch(() => {});
      };
      turn.signal.addEventListener('abort', abort, { once: true });
      try {
        await start(turn); throwIfAborted(turn.signal);
        idleBytes = 0;
        let resolve!: (reason: StopReason) => void, reject!: (error: unknown) => void;
        const result = new Promise<StopReason>((yes, no) => { resolve = yes; reject = no; });
        void result.catch(() => {});
        active = { turn, started: !config.events.start, bytes: 0, text: false, tools: new Map(), seenTools: new Set(), resolve, reject };
        await send(config.request, turn);
        const reason = await result;
        if (reason === 'cancelled') await close();
        return reason;
      } catch (error) { await close(); throw error; }
      finally {
        turn.signal.removeEventListener('abort', abort);
        if (turn.signal.aborted || closed) await close();
      }
    }, close,
  };
}
