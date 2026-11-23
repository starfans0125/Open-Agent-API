import { fork, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { AdapterError, abortable, throwIfAborted } from './types.js';
import { protocolDecoder } from './utf8.js';

function targetEnv(env: Record<string, string>) {
  const childEnv = { ...process.env, ...env };
  // Do not misidentify this isolated session as the enclosing Claude invocation.
  delete childEnv.CLAUDECODE;
  return childEnv;
}
export function launch(command: string, args: string[], cwd: string, env: Record<string, string> = {}): ChildProcessWithoutNullStreams {
  return spawn(command, args, { cwd, env: targetEnv(env), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', shell: false });
}

const signalledTargets = new WeakSet<ChildProcessWithoutNullStreams>();
export function launchForeground(command: string, args: string[], cwd: string, env: Record<string, string> = {}): ChildProcessWithoutNullStreams {
  if (process.platform === 'win32') return launch(command, args, cwd, env);
  // Only the target gets target-specific env/argv. The helper uses a private IPC channel.
  const child = fork(new URL('./foreground.mjs', import.meta.url), [], { cwd, env: {}, execArgv: [], detached: true, silent: true }) as ChildProcessWithoutNullStreams;
  child.once('message', message => { if (message === 'target-signalled') signalledTargets.add(child); });
  child.send({ command, args, env: targetEnv(env) }, error => { if (error && child.connected) child.disconnect(); });
  return child;
}

export function stopProcess(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return;
    // On macOS a group can disappear just before ChildProcess observes its exit.
    // Fall back to the owned child, never to a broader process search.
    if (code === 'EPERM' && child.pid) { child.kill(signal); return; }
    throw error;
  }
}

export function completed(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  const promise = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(signalledTargets.has(child) ? null : code));
  });
  void promise.catch(() => {});
  return promise;
}

const shutdowns = new WeakMap<ChildProcessWithoutNullStreams, Promise<void>>();
export function terminate(child: ChildProcessWithoutNullStreams, done: Promise<unknown>): Promise<void> {
  const existing = shutdowns.get(child);
  if (existing) return existing;
  const shutdown = (async () => {
    let kill: NodeJS.Timeout | undefined, limit: NodeJS.Timeout | undefined;
    try {
      stopProcess(child);
      await Promise.race([done.catch(() => {}), new Promise<void>((_resolve, reject) => {
        kill = setTimeout(() => {
          try { stopProcess(child, 'SIGKILL'); } catch (error) { reject(error); }
        }, 1500);
        limit = setTimeout(() => {
          child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
          if (child.connected) child.disconnect();
          child.unref();
          reject(new AdapterError('process_cleanup_timeout', 'Owned process cleanup could not be confirmed within its grace period.'));
        }, 2500);
      })]);
    } finally { clearTimeout(kill); clearTimeout(limit); }
  })();
  shutdowns.set(child, shutdown);
  return shutdown;
}

export class CommandRunner {
  private readonly cleanups = new Set<Promise<void>>();
  async run<T>(command: string, args: string[], cwd: string, env: Record<string, string>, signal: AbortSignal,
    consume: (child: ChildProcessWithoutNullStreams, done: Promise<number | null>) => Promise<T>): Promise<T> {
    throwIfAborted(signal);
    const child = launchForeground(command, args, cwd, env), done = completed(child);
    try { return await abortable(consume(child, done), signal); }
    finally {
      const cleanup = terminate(child, done);
      this.cleanups.add(cleanup);
      // Retain failed cleanup for close() to report, even after returning a timeout.
      void cleanup.then(() => this.cleanups.delete(cleanup), () => {});
      if (!signal.aborted) await cleanup;
    }
  }
  async close() { await Promise.all(this.cleanups); }
}

export async function* textChunks(stream: Readable, maxBytes: number, format: 'text' | 'json' = 'text'): AsyncGenerator<string> {
  const decoder = format === 'json' ? protocolDecoder('Process JSON output') : new StringDecoder('utf8');
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += buffer.byteLength;
    if (bytes > maxBytes) throw new AdapterError('output_limit', 'Backend output exceeded maxOutputBytes.');
    yield decoder.write(buffer);
  }
  const tail = decoder.end();
  if (tail) yield tail;
}

export async function* lines(stream: Readable, maxBytes: number): AsyncGenerator<string> {
  let pending = '';
  for await (const text of textChunks(stream, maxBytes, 'json')) {
    pending += text;
    let pos: number;
    while ((pos = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, pos).replace(/\r$/, '');
      pending = pending.slice(pos + 1);
      if (line.trim()) yield line;
    }
  }
  if (pending.trim()) yield pending;
}

export async function runReadOnly(command: string, args: string[], cwd: string, timeoutMs = 4000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = launchForeground(command, args, cwd);
  const done = completed(child);
  child.stdin.on('error', () => {}); child.stdin.end();
  let stdout = '', stderr = '';
  const timer = setTimeout(() => stopProcess(child, 'SIGKILL'), timeoutMs);
  try {
    await Promise.all([
      (async () => { for await (const text of textChunks(child.stdout, 256_000)) stdout += text; })(),
      (async () => { for await (const text of textChunks(child.stderr, 256_000)) stderr += text; })(),
      done,
    ]);
    return { code: await done, stdout, stderr };
  } finally { clearTimeout(timer); await terminate(child, done); }
}

export function withCancellation(child: ChildProcessWithoutNullStreams, signal: AbortSignal): () => void {
  let timer: NodeJS.Timeout | undefined;
  const abort = () => { stopProcess(child); timer = setTimeout(() => stopProcess(child, 'SIGKILL'), 1500); };
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return () => { signal.removeEventListener('abort', abort); clearTimeout(timer); };
}
