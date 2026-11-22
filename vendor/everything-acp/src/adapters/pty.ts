import stripAnsi from 'strip-ansi';
import type { IPty } from 'node-pty';
import type { ManifestOf } from '../manifest.js';
import type { AdapterSession, SessionContext } from '../types.js';
import { AdapterError, delay, throwIfAborted } from '../types.js';

export function ptySession(config: ManifestOf<'pty'>, session: SessionContext): AdapterSession {
  let terminal: IPty | undefined, output = '', exited = false, initialized = false;
  let exitPromise: Promise<void> = Promise.resolve();
  let closing: Promise<void> | undefined;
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
  async function wait(pattern: RegExp, signal: AbortSignal): Promise<RegExpExecArray> {
    while (true) {
      throwIfAborted(signal);
      if (Buffer.byteLength(output) > config.maxOutputBytes) throw new AdapterError('output_limit', 'PTY output exceeded maxOutputBytes.');
      if (failure?.test(output)) throw new AdapterError('backend_error', 'PTY matched failurePattern.');
      const match = pattern.exec(output);
      if (match) return match;
      if (exited) throw new AdapterError('unexpected_exit', 'PTY exited before the expected marker.');
      await delay(30, signal);
    }
  }
  return {
    async run(turn) {
      if (exited) throw new AdapterError('session_lost', 'This PTY session ended; create a new ACP session.');
      if (!terminal) {
        const pty = await import('node-pty');
        throwIfAborted(turn.signal);
        terminal = pty.spawn(config.command, config.args, { cwd: session.cwd,
          env: { ...process.env, ...config.env }, name: 'xterm-256color', cols: 160, rows: 40 });
        terminal.onData(text => {
          if (Buffer.byteLength(output) <= config.maxOutputBytes) output += stripAnsi(text).replace(/\r\n/g, '\n');
          if (Buffer.byteLength(output) > config.maxOutputBytes) { void close(); }
        });
        exitPromise = new Promise<void>(resolve => terminal!.onExit(() => { exited = true; resolve(); }));
      }
      const stop = () => { void close(); };
      turn.signal.addEventListener('abort', stop, { once: true });
      try {
        if (!initialized) { await wait(ready, turn.signal); initialized = true; }
        output = '';
        // A line-oriented PTY has no safe representation for arbitrary embedded control keys.
        if (/[\x00-\x08\x0b-\x1f\x7f]/.test(turn.text)) throw new AdapterError('invalid_input', 'PTY prompts may not contain terminal control characters.');
        terminal.write(turn.text.replace(/\r?\n/g, ' ') + config.submit);
        const match = await wait(done, turn.signal);
        let response = output.slice(0, match.index);
        const echo = turn.text.replace(/\r?\n/g, ' ');
        if (response.startsWith(`${echo}\n`)) response = response.slice(echo.length + 1);
        if (!response.trim()) throw new AdapterError('empty_output', 'PTY completed without visible output.');
        await turn.emit(response.trim());
        return 'end_turn';
      } catch (error) { await close(); throw error; }
      finally { turn.signal.removeEventListener('abort', stop); }
    },
    close,
  };
}
