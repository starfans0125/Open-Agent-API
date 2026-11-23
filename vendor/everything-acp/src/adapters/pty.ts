import { StringDecoder } from 'node:string_decoder';
import type { IPty } from 'node-pty';
import type { ManifestOf } from '../manifest.js';
import type { AdapterSession, SessionContext } from '../types.js';
import { AdapterError, throwIfAborted } from '../types.js';
import { TerminalText } from '../terminal-text.js';

export function ptyPayload(output: string, echo?: string): string | undefined {
  if (echo === undefined) return output;
  if (!output.startsWith(echo)) return echo.startsWith(output) ? undefined : output;
  const boundary = output.slice(echo.length, echo.length + 2);
  if (boundary.startsWith('\n')) return output.slice(echo.length + 1);
  if (boundary === '\r\n') return output.slice(echo.length + 2);
  // Do not run marker regexes against a possible echo before its line ending arrives.
  return boundary === '' || boundary === '\r' ? undefined : output;
}

export function ptySession(config: ManifestOf<'pty'>, session: SessionContext): AdapterSession {
  let terminal: IPty | undefined, output = '', exited = false, initialized = false;
  const decoder = new StringDecoder('utf8');
  const display = new TerminalText(true);
  let displayError: unknown;
  let receivedBytes = 0;
  let exitPromise: Promise<void> = Promise.resolve();
  let closing: Promise<void> | undefined;
  let wake: ((urgent?: boolean) => void) | undefined;
  const ready = new RegExp(config.readyPattern), done = new RegExp(config.donePattern);
  const failure = config.failurePattern ? new RegExp(config.failurePattern) : undefined;
  const kill = (signal: NodeJS.Signals) => {
    if (!terminal || exited) return;
    try {
      if (process.platform !== 'win32') process.kill(-terminal.pid, signal);
      else terminal.kill(signal);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  };
  const close = () => closing ??= (async () => {
    kill('SIGTERM');
    const timer = setTimeout(() => kill('SIGKILL'), 1000);
    try { await exitPromise; } finally { clearTimeout(timer); exited = true; }
  })();
  function waitForUpdate(signal: AbortSignal, coalesceMs?: number): Promise<void> {
    throwIfAborted(signal);
    return new Promise(resolve => {
      let timer: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(timer); wake = undefined;
        signal.removeEventListener('abort', finish); resolve();
      };
      wake = urgent => { if (urgent || coalesceMs === undefined) finish(); };
      signal.addEventListener('abort', finish, { once:true });
      if (coalesceMs !== undefined) timer = setTimeout(finish, Math.ceil(coalesceMs));
    });
  }
  async function wait(pattern: RegExp, signal: AbortSignal, echo?: string): Promise<string> {
    let scanned = -1, nextScan = 0;
    while (true) {
      throwIfAborted(signal);
      if (displayError) throw displayError;
      if (receivedBytes > config.maxOutputBytes) throw new AdapterError('output_limit', 'PTY output exceeded maxOutputBytes.');
      if (scanned !== output.length) {
        // Regexes may span the entire buffer. Coalesce bursts, but never poll idle output.
        const remaining = nextScan - performance.now();
        if (!exited && remaining > 0) { await waitForUpdate(signal, remaining); continue; }
        const payload = ptyPayload(output, echo);
        if (payload !== undefined) {
          if (failure?.test(payload)) throw new AdapterError('backend_error', 'PTY matched failurePattern.');
          const match = pattern.exec(payload);
          if (match) return payload.slice(0, match.index);
        }
        scanned = output.length;
        if (scanned) nextScan = performance.now() + 30;
      }
      if (exited) throw new AdapterError('unexpected_exit', 'PTY exited before the expected marker.');
      await waitForUpdate(signal);
    }
  }
  function checkWritable(signal: AbortSignal) {
    throwIfAborted(signal);
    if (closing || exited) throw new AdapterError('session_lost', 'This PTY session ended; create a new ACP session.');
  }
  return {
    async run(turn) {
      if (turn.signal.aborted) { await close(); throwIfAborted(turn.signal); }
      checkWritable(turn.signal);
      // Normalize complete line endings first; a bare carriage return is a terminal key.
      const line = turn.text.replace(/\r?\n/g, ' ');
      if (/[\x00-\x08\x0b-\x1f\x7f]/.test(line)) throw new AdapterError('invalid_input', 'PTY prompts may not contain terminal control characters.');
      if (!terminal) {
        const pty = await import('node-pty');
        checkWritable(turn.signal);
        terminal = pty.spawn(config.command, config.args, { cwd: session.cwd,
          env: { ...process.env, ...config.env }, name: 'xterm-256color', cols: 160, rows: 40,
          ...(process.platform !== 'win32' ? { encoding: null } : {}) });
        terminal.onData((chunk: string | Buffer) => {
          if (displayError || receivedBytes > config.maxOutputBytes) return;
          // POSIX exposes raw bytes; the Windows driver supplies decoded text.
          receivedBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
          if (receivedBytes > config.maxOutputBytes) { wake?.(true); void close().catch(() => {}); return; }
          try {
            const visible = display.write(typeof chunk === 'string' ? chunk : decoder.write(chunk));
            if (visible) { output += visible; wake?.(); }
          } catch (error) { displayError = error; wake?.(true); void close().catch(() => {}); }
        });
        exitPromise = new Promise<void>(resolve => terminal!.onExit(() => {
          if (!displayError && receivedBytes <= config.maxOutputBytes) {
            try { output += display.write(decoder.end()) + display.end(); } catch (error) { displayError = error; }
          }
          exited = true; wake?.(true); resolve();
        }));
      }
      const stop = () => { void close().catch(() => {}); };
      turn.signal.addEventListener('abort', stop, { once: true });
      try {
        if (!initialized) { await wait(ready, turn.signal); initialized = true; }
        checkWritable(turn.signal);
        if (displayError) throw displayError;
        if (receivedBytes > config.maxOutputBytes) throw new AdapterError('output_limit', 'PTY output exceeded maxOutputBytes.');
        output = ''; receivedBytes = 0;
        terminal.write(line + config.submit);
        const response = await wait(done, turn.signal, config.inputEcho === 'none' ? undefined : line);
        if (!response.trim()) throw new AdapterError('empty_output', 'PTY completed without visible output.');
        throwIfAborted(turn.signal);
        await turn.emit(response.trim()); throwIfAborted(turn.signal);
        return 'end_turn';
      } catch (error) { await close(); throw error; }
      finally { turn.signal.removeEventListener('abort', stop); }
    },
    close,
  };
}
