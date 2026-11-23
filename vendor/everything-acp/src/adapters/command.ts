import type { ManifestOf } from '../manifest.js';
import type { AdapterSession, SessionContext, Turn } from '../types.js';
import { AdapterError, getPath, transcript } from '../types.js';
import { TerminalText } from '../terminal-text.js';
import { CommandRunner, lines, textChunks } from '../process.js';
import { parseProtocolJson } from '../syntax.js';

export function commandSession(config: ManifestOf<'command'>, session: SessionContext): AdapterSession {
  const runner = new CommandRunner();
  return {
    async run(turn: Turn) {
      const input = config.history === 'replay' ? transcript(turn.history, turn.text) : turn.text;
      const args = config.args.map(arg => arg.replaceAll('{prompt}', () => input));
      return runner.run(config.command, args, session.cwd, config.env, turn.signal, async (child, done) => {
        // Drain diagnostics without mixing them into the ACP stream.
        child.stderr.resume(); child.stdin.on('error', () => {});
        child.stdin.end(config.input === 'stdin' ? input : undefined);
        let emitted = false;
        const display = config.output === 'text' ? new TerminalText() : undefined;
        if (display) {
          for await (const text of textChunks(child.stdout, config.maxOutputBytes)) {
            const visible = display.write(text);
            if (visible) { await turn.emit(visible); emitted = true; }
          }
        } else if (config.output === 'json') {
          let json = '';
          for await (const text of textChunks(child.stdout, config.maxOutputBytes, 'json')) json += text;
          const value = parseProtocolJson(json, 'invalid_output', config.maxOutputBytes);
          const text = getPath(value, config.textPath ?? 'text');
          if (typeof text !== 'string') throw new AdapterError('invalid_output', 'JSON response did not contain the configured textPath.');
          await turn.emit(text); emitted = Boolean(text);
        } else {
          for await (const line of lines(child.stdout, config.maxOutputBytes)) {
            const value = parseProtocolJson(line, 'invalid_output', config.maxOutputBytes);
            const text = getPath(value, config.textPath ?? 'text');
            if (typeof text !== 'string') throw new AdapterError('invalid_output', 'NDJSON response did not contain the configured textPath.');
            await turn.emit(text); emitted ||= Boolean(text);
          }
        }
        if (turn.signal.aborted) return 'cancelled';
        const code = await done;
        if (code !== 0) throw new AdapterError('backend_exit', `Backend exited with status ${code ?? 'signal'}.`);
        display?.end();
        if (!emitted) throw new AdapterError('empty_output', 'Backend returned no response.');
        return 'end_turn';
      });
    },
    close: () => runner.close(),
  };
}
