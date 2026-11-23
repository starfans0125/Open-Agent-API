import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import { readManifest, type Manifest } from './manifest.js';
import { completed, launch, terminate } from './process.js';
import { VERSION } from './version.js';
import { checkWrapper } from './wrapper-check.js';
import { BoundedText } from './bounded-text.js';
import { withVerificationReport } from './verification-report.js';
import { isBinName, resolvePackageEntry, type PackageEntry } from './package-entry.js';
import { AdapterError } from './types.js';
import { handshakeEvidence, requireAgentName, validExpectedAgent, type HandshakeEvidence } from './handshake.js';

export interface VerifyOptions { prompt?: string; expect?: string; expectAgent?:string; approve?: boolean; timeoutMs?: number; cwd?: string; recordSha256?: string; reportPath?: string; signal?: AbortSignal; bin?:string }
export interface Verification {
  ok: boolean;
  status: 'protocol-only' | 'live' | 'blocked' | 'failed';
  agent: string;
  checks: string[];
  output: string;
  stopReason?: string;
  error?: string;
  errorKind?: string;
  cleanupError?: string;
  packageCheck?: Awaited<ReturnType<typeof checkWrapper>>;
  entrypoint?: PackageEntry;
  expectedAgent?: string;
  handshake?: HandshakeEvidence;
}

function deadline(ms: number) {
  const controller = new AbortController(), end = performance.now()+ms;
  const expire = () => controller.abort(new DOMException('Verification timed out.','TimeoutError'));
  const timer = setTimeout(expire,ms); timer.unref();
  return { signal:controller.signal, dispose:() => clearTimeout(timer), check() {
    // Synchronous parsing can pass the deadline before the timer callback runs.
    if (performance.now() >= end && !controller.signal.aborted) expire();
    controller.signal.throwIfAborted();
  } };
}

function combine(timeout: AbortSignal | undefined, caller: AbortSignal | undefined) {
  return timeout && caller ? AbortSignal.any([caller,timeout]) : caller ?? timeout;
}

export async function verify(directory: string, options: VerifyOptions = {}): Promise<Verification> {
  if (options.expectAgent !== undefined && !validExpectedAgent(options.expectAgent))
    throw new Error('--expect-agent requires a nonblank name of at most 4096 UTF-8 bytes.');
  if (options.bin !== undefined && !isBinName(options.bin)) throw new Error('--bin requires a declared command name, not a path.');
  if (options.prompt !== undefined && (typeof options.prompt !== 'string' || !options.prompt.trim()))
    throw new Error('A non-empty --prompt is required for live verification.');
  if (options.expect !== undefined && options.prompt === undefined) throw new Error('--expect requires an explicit --prompt.');
  if (options.expect !== undefined && (typeof options.expect !== 'string' || !options.expect.length))
    throw new Error('A non-empty --expect value is required.');
  if (options.timeoutMs !== undefined && (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 100 || options.timeoutMs > 3_600_000))
    throw new Error('Verification timeoutMs must be an integer from 100 to 3600000.');
  if (options.approve !== undefined && typeof options.approve !== 'boolean') throw new Error('Verification approve must be a boolean.');
  if (options.cwd !== undefined && (typeof options.cwd !== 'string' || !options.cwd.trim())) throw new Error('Expected a non-empty verification cwd.');
  const budget = options.timeoutMs === undefined ? undefined : deadline(options.timeoutMs);
  try {
    const signal = combine(budget?.signal,options.signal);
    const run = async (onLaunch?: () => void): Promise<Verification> => {
      const report: Verification = { ok:false, status:'failed', agent:'unknown', checks:[], output:'' };
      if (options.expectAgent !== undefined) report.expectedAgent = options.expectAgent;
      let launched = false;
      try {
        return await runVerification(directory,options,report,budget,signal,() => { onLaunch?.(); launched = true; });
      } catch (error) {
        if (!launched && signal?.aborted) {
          const expired = budget?.signal.aborted && signal.reason === budget.signal.reason;
          return {...report,status:'failed',errorKind:expired ? 'timeout' : 'cancelled',
            error:`Verification ${expired ? 'timed out' : 'cancelled'} before wrapper launch. No wrapper was started.`};
        }
        throw error;
      }
    };
    return options.reportPath !== undefined ? await withVerificationReport(options.reportPath,run) : await run();
  }
  finally { budget?.dispose(); }
}

async function runVerification(directory: string, options: VerifyOptions, report: Verification,
  budget: ReturnType<typeof deadline> | undefined, signal: AbortSignal | undefined, onLaunch: () => void): Promise<Verification> {
  const dir = resolve(directory);
  const checkpoint = () => { signal?.throwIfAborted(); budget?.check(); };
  checkpoint();
  if (options.recordSha256 !== undefined) {
    try { report.packageCheck = await checkWrapper(dir,{recordSha256:options.recordSha256,...(signal ? {signal} : {})}); }
    catch (error) {
      checkpoint();
      return {...report,status:'blocked',errorKind:'package_check_failed',error:error instanceof Error ? error.message : 'Could not check the package record.'};
    }
    checkpoint();
    const {status} = report.packageCheck;
    if (status !== 'match') {
      const problems = {
        unrecorded:['package_unrecorded','No wrapper build record is available.'],
        'record-mismatch':['record_mismatch','Wrapper build record does not match the supplied digest.'],
        drift:['package_drift','Package contents differ from the pinned build record.'],
      } as const;
      const [errorKind,reason] = problems[status];
      return {...report,status:'blocked',errorKind,error:reason+' No wrapper was started.'};
    }
    report.checks.push('package-record');
  }
  let config: Manifest;
  try { config = await readManifest(join(dir, 'adapter.json'),signal); }
  catch {
    checkpoint();
    return {...report,status:'blocked',errorKind:'invalid_manifest',error:'Cannot read or validate adapter.json. Use compile to inspect it. No wrapper was started.'};
  }
  checkpoint();
  report.agent = config.id; report.checks.push('manifest');
  let entry: string;
  try {
    const selected = await resolvePackageEntry(dir,config.id,options.bin,signal);
    checkpoint();
    entry = selected.file; report.entrypoint = selected.entry; report.checks.push('entrypoint');
  } catch (error) {
    checkpoint();
    if (error instanceof AdapterError) return {...report,status:'blocked',errorKind:error.kind,error:error.message+' No wrapper was started.'};
    throw error;
  }
  if (config.status === 'draft') return { ...report, status: 'blocked', error: 'Adapter is a draft; complete it before verification.' };
  const timeout = budget?.signal ?? AbortSignal.timeout(options.prompt ? config.timeoutMs + 5000 : 10_000);
  const exchangeSignal = (budget ? signal : combine(timeout,options.signal)) ?? timeout;
  const temporary = options.cwd ? undefined : await mkdtemp(join(tmpdir(), 'everything-acp-verify-'));
  try {
    const cwd = options.cwd ? resolve(options.cwd) : temporary!;
    checkpoint(); exchangeSignal.throwIfAborted();
    onLaunch();
    const child = launch(process.execPath, [entry, '--stdio'], dir);
    const done = completed(child); child.stderr.resume();
    try { return await exchange(child,config,cwd,options,report,exchangeSignal,timeout); }
    finally { await terminate(child,done); }
  } finally { if (temporary) await rm(temporary, { recursive:true, force:true }); }
}

async function exchange(child: ChildProcessWithoutNullStreams, config: Manifest, cwd: string, options: VerifyOptions,
  report: Verification, signal: AbortSignal, timeout: AbortSignal): Promise<Verification> {
  let permissionDenied = false, activeSession: string | undefined, overflow = false;
  let closableSession: string | undefined, interrupting = false, forceClose: NodeJS.Timeout | undefined;
  const answer = new BoundedText(config.maxOutputBytes);
  const connection: acp.ClientConnection = acp.client({ name: 'everything-acp-verify' })
    .onRequest('session/request_permission', ({ params }) => {
      const inTurn = activeSession !== undefined && params.sessionId === activeSession;
      const allow = inTurn && !interrupting && options.approve;
      const option = params.options.find(option => option.kind === (allow ? 'allow_once' : 'reject_once'));
      permissionDenied ||= inTurn && (!allow || !option);
      return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
    })
    .onNotification('session/update', ({ params }) => {
      if (activeSession === undefined || params.sessionId !== activeSession || interrupting) return;
      if (params.update.sessionUpdate === 'agent_message_chunk' && params.update.content.type === 'text') {
        if (!answer.append(params.update.content.text)) {
          overflow = true;
          interrupt(new Error('Verification response exceeded maxOutputBytes.'));
        }
      }
    })
    .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  function interrupt(reason: Error) {
    if (interrupting) return;
    interrupting = true;
    if (!activeSession) { connection.close(reason); return; }
    // Give the active turn a bounded chance to observe cancel; delivery is not
    // confirmation that a remote effect stopped. Never resubmit the prompt.
    forceClose = setTimeout(() => connection.close(reason),150);
    void connection.agent.notify('session/cancel',{sessionId:activeSession}).catch(() => connection.close(reason));
  }
  const stop = () => interrupt(new Error('Verification interrupted.'));
  function fail(error: unknown) {
    report.ok = false; report.status = 'failed';
    if (overflow) { report.errorKind = 'output_limit'; report.error = 'Verification response exceeded maxOutputBytes.'; return; }
    if (signal.aborted) {
      const expired = timeout.aborted && signal.reason === timeout.reason;
      report.errorKind = expired ? 'timeout' : 'cancelled'; report.error = `Verification ${expired ? 'timed out' : 'cancelled'}; no task was retried.`; return;
    }
    if (error instanceof acp.RequestError) {
      if (error.code === acp.RequestError.authRequired().code) report.status = 'blocked';
      const kind = error.data && typeof error.data === 'object' && 'kind' in error.data ? error.data.kind : undefined;
      if (typeof kind === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(kind)) report.errorKind = kind;
    }
    if (error instanceof AdapterError && (error.kind === 'agent_name_missing' || error.kind === 'agent_name_mismatch')) {
      report.status = 'blocked'; report.errorKind = error.kind;
    }
    report.error = error instanceof Error ? error.message : 'Verification failed.';
  }
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const init = await connection.agent.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: 'everything-acp-verify', version: VERSION }, clientCapabilities: {} });
    report.handshake = handshakeEvidence(init);
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error('Protocol version mismatch.');
    report.checks.push('initialize');
    if (options.expectAgent !== undefined) {
      requireAgentName(init.agentInfo,options.expectAgent);
      report.checks.push('expected-agent');
    }
    const session = await connection.agent.request('session/new', { cwd, mcpServers: [] });
    if (!session.sessionId) throw new Error('Session ID missing.');
    if (init.agentCapabilities?.sessionCapabilities?.close != null) closableSession = session.sessionId;
    report.checks.push('session/new');
    if (options.prompt) {
      activeSession = session.sessionId;
      let response: acp.PromptResponse;
      try {
        response = await connection.agent.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: options.prompt }] });
      } finally { activeSession = undefined; report.output = answer.text; }
      if (interrupting) throw new Error('Verification interrupted.');
      report.stopReason = response.stopReason;
      if (permissionDenied || response.stopReason === 'refusal') {
        report.status = 'blocked'; report.error = 'Permission denied. Use --approve only for a target and task you trust.';
      } else {
        if (response.stopReason !== 'end_turn' || !report.output.trim()) throw new Error('Backend did not complete with non-empty output.');
        if (options.expect && !report.output.includes(options.expect)) throw new Error('Response did not contain the expected text.');
        report.checks.push('real-prompt', ...(options.expect ? ['expected-output'] : []));
      }
    }
    if (report.error === undefined) { report.ok = true; report.status = options.prompt ? 'live' : 'protocol-only'; }
  } catch (error) { fail(error); }
  try {
    if (closableSession && !interrupting) {
      await connection.agent.request('session/close',{sessionId:closableSession});
      report.checks.push('close');
    }
  } catch (error) {
    if (report.error === undefined) fail(error);
    else report.cleanupError = error instanceof Error ? error.message : 'Session close failed.';
  } finally {
    clearTimeout(forceClose);
    signal.removeEventListener('abort', stop);
    connection.close();
  }
  return report;
}
