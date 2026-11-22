import { access, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { AXSelector, ManifestOf } from '../manifest.js';
import type { AdapterSession, SessionContext } from '../types.js';
import { AdapterError, delay, throwIfAborted } from '../types.js';
import { completed, launch, terminate, textChunks, withCancellation } from '../process.js';

let compiling: Promise<string> | undefined;
async function helper(config: ManifestOf<'desktop'>): Promise<string> {
  if (config.helperPath) return resolve(config.helperPath);
  if (process.platform !== 'darwin') throw new AdapterError('unsupported_platform', 'Desktop adapter v1 requires macOS.');
  if (!compiling) compiling = (async () => {
    const source = fileURLToPath(new URL('../native/ax.swift', import.meta.url));
    const binary = resolve(dirname(source), '.cache', 'everything-acp-ax');
    try { await access(binary); return binary; } catch { /* Compile the bundled helper once. */ }
    await mkdir(dirname(binary), { recursive: true });
    const child = launch('/usr/bin/swiftc', [source, '-o', binary], dirname(source));
    const done = completed(child); child.stdout.resume(); child.stderr.resume(); child.stdin.end();
    const timer = setTimeout(() => { void terminate(child, done).catch(() => {}); }, 120_000);
    try { if (await done !== 0) throw new AdapterError('helper_build', 'Could not build AX helper; install Xcode command-line tools.'); }
    finally { clearTimeout(timer); }
    return binary;
  })();
  return compiling;
}

export async function desktopAction(config: ManifestOf<'desktop'>, action: string, selector?: AXSelector, value?: string, signal = new AbortController().signal): Promise<Record<string, unknown>> {
  throwIfAborted(signal);
  const executable = await helper(config);
  throwIfAborted(signal);
  const child = launch(executable, [], process.cwd());
  const done = completed(child);
  const release = withCancellation(child, signal);
  const timer = setTimeout(() => { void terminate(child, done).catch(() => {}); }, 10_000);
  child.stderr.resume(); child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ bundleId: config.bundleId, action, selector, value }));
  try {
    let output = '';
    for await (const text of textChunks(child.stdout, config.maxOutputBytes)) output += text;
    const result = JSON.parse(output) as Record<string, unknown>;
    if (await done !== 0 || result.error) throw new AdapterError('desktop_access', String(result.error ?? 'Desktop helper failed.'));
    return result;
  } finally { release(); clearTimeout(timer); await terminate(child, done); }
}

export function desktopSession(config: ManifestOf<'desktop'>, _session: SessionContext): AdapterSession {
  let initialized = false, broken = false;
  let stopping: Promise<unknown> | undefined;
  return {
    async run(turn) {
      if (broken) throw new AdapterError('session_lost', 'Interrupted desktop session needs a new ACP session.');
      if (!initialized) {
        await desktopAction(config, 'press', config.newSession, undefined, turn.signal);
        initialized = true;
      }
      const before: Record<string, unknown> = await desktopAction(config, 'get', config.response, undefined, turn.signal).catch(() => ({ value: '' }));
      const cancel = () => {
        broken = true;
        if (config.stop) stopping = desktopAction(config, 'press', config.stop).catch(() => {});
      };
      turn.signal.addEventListener('abort', cancel, { once: true });
      try {
        await desktopAction(config, 'set', config.input, turn.text, turn.signal);
        await desktopAction(config, 'press', config.submit, undefined, turn.signal);
        while (true) {
          throwIfAborted(turn.signal);
          const present = await desktopAction(config, 'exists', config.response, undefined, turn.signal);
          if (!present.exists) { await delay(250, turn.signal); continue; }
          const response = await desktopAction(config, 'get', config.response, undefined, turn.signal);
          const completion = await desktopAction(config, 'exists', config.done, undefined, turn.signal);
          const text = String(response.value || response.title || '');
          if (text && text !== String(before.value || before.title || '') && completion.exists && completion.enabled) {
            await turn.emit(text); return 'end_turn';
          }
          await delay(250, turn.signal);
        }
      } finally { turn.signal.removeEventListener('abort', cancel); }
    },
    async close() { broken = true; await stopping; },
  };
}
