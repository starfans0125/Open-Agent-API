import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import { readManifest } from './manifest.js';
import { completed, launch, terminate } from './process.js';
import { VERSION } from './version.js';

export interface VerifyOptions { prompt?: string; expect?: string; approve?: boolean; timeoutMs?: number; cwd?: string }
export interface Verification {
  ok: boolean;
  status: 'protocol-only' | 'live' | 'blocked' | 'failed';
  agent: string;
  checks: string[];
  output: string;
  stopReason?: string;
  error?: string;
  errorKind?: string;
}

export async function verify(directory: string, options: VerifyOptions = {}): Promise<Verification> {
  const dir = resolve(directory);
  const config = await readManifest(join(dir, 'adapter.json'));
  const packageJson = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const entry = join(dir, Object.values(packageJson.bin as Record<string, string>)[0]!);
  if (!existsSync(entry)) throw new Error('Wrapper entrypoint is missing.');
  const report: Verification = { ok: false, status: 'failed', agent: config.id, checks: ['manifest', 'entrypoint'], output: '' };
  if (config.status === 'draft') return { ...report, status: 'blocked', error: 'Adapter is a draft; complete it before verification.' };
  const temporary = options.cwd ? undefined : await mkdtemp(join(tmpdir(), 'everything-acp-verify-'));
  const cwd = options.cwd ? resolve(options.cwd) : temporary!;
  const child = launch(process.execPath, [entry, '--stdio'], dir);
  const done = completed(child); child.stderr.resume();
  const timeoutMs = options.timeoutMs ?? (options.prompt ? config.timeoutMs + 5000 : 10_000);
  const timeout = AbortSignal.timeout(timeoutMs);
  let permissionDenied = false;
  const connection = acp.client({ name: 'everything-acp-verify' })
    .onRequest('session/request_permission', ({ params }) => {
      const option = options.approve ? params.options.find(option => option.kind === 'allow_once') : params.options.find(option => option.kind === 'reject_once');
      permissionDenied ||= !options.approve;
      return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
    })
    .onNotification('session/update', ({ params }) => {
      if (params.update.sessionUpdate === 'agent_message_chunk' && params.update.content.type === 'text') report.output += params.update.content.text;
    })
    .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  const stop = () => connection.close(new Error('Verification timeout.'));
  timeout.addEventListener('abort', stop, { once: true });
  try {
    const init = await connection.agent.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: 'everything-acp-verify', version: VERSION }, clientCapabilities: {} });
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error('Protocol version mismatch.');
    report.checks.push('initialize');
    const session = await connection.agent.request('session/new', { cwd, mcpServers: [] });
    if (!session.sessionId) throw new Error('Session ID missing.');
    report.checks.push('session/new');
    if (options.prompt) {
      const response = await connection.agent.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: options.prompt }] });
      report.stopReason = response.stopReason;
      if (permissionDenied || response.stopReason === 'refusal') return { ...report, status: 'blocked', error: 'Permission denied. Use --approve only for a target and task you trust.' };
      if (response.stopReason !== 'end_turn' || !report.output.trim()) throw new Error('Backend did not complete with non-empty output.');
      if (options.expect && !report.output.includes(options.expect)) throw new Error('Response did not contain the expected text.');
      report.checks.push('real-prompt', ...(options.expect ? ['expected-output'] : []));
    }
    await connection.agent.notify('session/cancel', { sessionId: session.sessionId });
    if (init.agentCapabilities?.sessionCapabilities?.close != null) {
      await connection.agent.request('session/close', { sessionId: session.sessionId });
      report.checks.push('close');
    }
    report.ok = true; report.status = options.prompt ? 'live' : 'protocol-only';
    return report;
  } catch (error) {
    if (error instanceof acp.RequestError) {
      if (error.code === acp.RequestError.authRequired().code) report.status = 'blocked';
      const kind = error.data && typeof error.data === 'object' && 'kind' in error.data ? error.data.kind : undefined;
      if (typeof kind === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(kind)) report.errorKind = kind;
    }
    report.error = error instanceof Error ? error.message : 'Verification failed.';
    return report;
  } finally {
    timeout.removeEventListener('abort', stop);
    connection.close(); await terminate(child, done);
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}
