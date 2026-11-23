import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { AXSelector, ManifestOf } from '../manifest.js';
import type { AdapterSession, SessionContext } from '../types.js';
import { AdapterError, delay, throwIfAborted } from '../types.js';
import { completed, launch, terminate, textChunks, withCancellation } from '../process.js';
import { parseProtocolJson } from '../syntax.js';
import { cachedDesktopHelper } from './desktop-helper-cache.js';
import { completedSample } from './ui-observation.js';

async function helper(config: ManifestOf<'desktop'>): Promise<string> {
  if (config.helperPath) return resolve(config.helperPath);
  if (process.platform !== 'darwin') throw new AdapterError('unsupported_platform', 'Desktop adapter v1 requires macOS.');
  const source = fileURLToPath(new URL('../native/ax.swift', import.meta.url));
  return cachedDesktopHelper(resolve(dirname(source), '.cache'), async binary => {
    const child = launch('/usr/bin/swiftc', [source, resolve(dirname(source), 'AXObservation.swift'), '-o', binary], dirname(source));
    const done = completed(child); child.stdout.resume(); child.stderr.resume(); child.stdin.end();
    const timer = setTimeout(() => { void terminate(child, done).catch(() => {}); }, 120_000);
    try { if (await done !== 0) throw new AdapterError('helper_build', 'Could not build AX helper; install Xcode command-line tools.'); }
    finally { clearTimeout(timer); }
  });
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
    for await (const text of textChunks(child.stdout, config.maxOutputBytes, 'json')) output += text;
    const parsed = parseProtocolJson(output, 'desktop_access', config.maxOutputBytes);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AdapterError('desktop_access', 'Expected an accessibility helper result object.');
    const result = parsed as Record<string, unknown>;
    if (await done !== 0 || result.error) throw new AdapterError('desktop_access', String(result.error ?? 'Desktop helper failed.'));
    return result;
  } finally { release(); clearTimeout(timer); await terminate(child, done); }
}

export function desktopSession(config: ManifestOf<'desktop'>, _session: SessionContext): AdapterSession {
  let initialized = false, broken = false;
  let stopping: Promise<unknown> | undefined;
  async function present(selector: AXSelector, signal: AbortSignal, requireEnabled = false): Promise<boolean> {
    const { exists, enabled } = await desktopAction(config, 'exists', selector, undefined, signal);
    if (typeof exists !== 'boolean' || (exists && requireEnabled && typeof enabled !== 'boolean'))
      throw new AdapterError('desktop_access', 'Accessibility helper returned an invalid selector observation.');
    return exists && (!requireEnabled || enabled === true);
  }
  async function reply(signal: AbortSignal): Promise<string | undefined> {
    if (!await present(config.response, signal)) return undefined;
    const { value, title } = await desktopAction(config, 'get', config.response, undefined, signal);
    if ((value !== undefined && typeof value !== 'string') || (title !== undefined && typeof title !== 'string') ||
      (value === undefined && title === undefined)) throw new AdapterError('desktop_access', 'Accessibility helper returned no readable response fields.');
    return value || title || '';
  }
  return {
    async run(turn) {
      if (broken) throw new AdapterError('session_lost', 'Interrupted desktop session needs a new ACP session.');
      if (!initialized) {
        await desktopAction(config, 'press', config.newSession, undefined, turn.signal);
        initialized = true;
      }
      const before = await reply(turn.signal);
      let awaitingReply = false;
      const cancel = () => {
        broken = true;
        if (awaitingReply && config.stop && !stopping) stopping = desktopAction(config, 'press', config.stop).catch(() => {});
      };
      turn.signal.addEventListener('abort', cancel, { once: true });
      try {
        await desktopAction(config, 'set', config.input, turn.text, turn.signal);
        await desktopAction(config, 'press', config.submit, undefined, turn.signal);
        awaitingReply = true;
        // Only a confirmed press lets this turn stop the shared UI. Cancellation
        // may have arrived just before the helper's acknowledgement was read.
        if (turn.signal.aborted) cancel();
        while (true) {
          throwIfAborted(turn.signal);
          const text = await completedSample(() => present(config.done, turn.signal, true), async () => {
            const observed = await reply(turn.signal);
            return observed && observed !== before ? observed : undefined;
          });
          if (text !== undefined) {
            awaitingReply = false;
            throwIfAborted(turn.signal);
            await turn.emit(text); throwIfAborted(turn.signal); return 'end_turn';
          }
          await delay(250, turn.signal);
        }
      } finally { turn.signal.removeEventListener('abort', cancel); }
    },
    async close() { broken = true; await stopping; },
  };
}
