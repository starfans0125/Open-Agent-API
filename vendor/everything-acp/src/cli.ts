#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import { readFile, writeFile, stat, mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { analyze, scan, findCommand } from './discovery.js';
import { wrap } from './generate.js';
import { manifestSchema, parseManifest, readManifest, readManifestDocument, type Manifest } from './manifest.js';
import { verify } from './verify.js';
import { serve } from './server.js';
import { desktopAction } from './adapters/desktop.js';
import { z } from 'zod';
import { linksSchema, peerSchema } from './recipe-schema.js';
import { hostAgent } from './network/host.js';
import { callRemote, connectRemoteStdio, discoverPeer, lookupTaskReceipt } from './network/client.js';
import { receiptFile, type TaskReceipt } from './network/receipts.js';
import { compileManifest, inspectKernel } from './kernel.js';
import { VERSION } from './version.js';
import { checkWrapper } from './wrapper-check.js';
import { listPackageEntries } from './package-entry.js';
import { recoverVerificationReport } from './verification-report.js';

const program = new Command();
program.name('everything-acp').description('Wrap non-ACP agents as independent standard ACP agents.')
  .version(VERSION).option('--json', 'Print a stable JSON envelope').exitOverride();
const print = (data: unknown): void => { process.stdout.write(program.opts().json ? `${JSON.stringify({ ok: true, data }, null, 2)}\n` : `${typeof data === 'string' ? data : JSON.stringify(data, null, 2)}\n`); };

program.command('scan').description('Discover local agent executables and applications without calling models')
  .option('--target <target...>', 'Inspect additional, unfamiliar commands, source trees or interface files')
  .option('--peers <path>', 'Discover authenticated nodes from an explicit peer allowlist')
  .action(async options => {
    const local = await scan();
    if (!options.target && !options.peers) { print(local); return; }
    const targets = [];
    for (const target of options.target ?? []) {
      try { targets.push(await analyze(target)); } catch { targets.push({ target, status: 'unresolved' }); }
    }
    const peers = [];
    if (options.peers) {
      const links = linksSchema.parse(JSON.parse(await readFile(options.peers, 'utf8')));
      for (const peer of links.peers) {
        try { peers.push({ id: peer.id, card: await discoverPeer(peer) }); } catch { peers.push({ id: peer.id, status: 'unreachable-or-unauthorized' }); }
      }
    }
    print({ local, targets, peers });
  });
program.command('inspect <target>').description('Inspect a command help page, source directory, URL or app; no model calls')
  .action(async target => print(await analyze(target)));
program.command('doctor').description('Check the local runtime and optional adapter dependencies')
  .action(async () => {
    const result: Record<string, unknown> = { node: process.version, platform: process.platform, arch: process.arch, acp: 'v1',
      drivers: ['generic-http-recipe', 'generic-command-recipe', 'native-jsonl', 'command', 'pty', 'browser', 'desktop', 'module', 'native-acp'],
      network: { transport: 'experimental-streamable-http', authentication: 'bearer-token', defaultBinding: 'loopback' },
      auth: 'original target or environment variables', swiftc: await findCommand('swiftc') ?? null };
    for (const dependency of ['node-pty', 'playwright']) {
      try { await import(dependency); result[dependency] = 'available'; }
      catch { result[dependency] = 'not installed or native build missing'; }
    }
    print(result);
  });
program.command('schema').description('Print the EACP Adapter v1 JSON Schema').action(() => print(z.toJSONSchema(manifestSchema)));
program.command('compile <manifest>').description('Validate and fingerprint the complete v1 grammar offline; never calls a target')
  .action(async path => {
    const { manifest, ...compiled } = compileManifest(await readManifestDocument(resolve(path)));
    print({ ...compiled, adapterType: manifest.type, status: manifest.status, liveTested: false });
  });
program.command('kernel').description('Verify all published runtime files and show their reproducible fingerprints')
  .action(async () => {
    const { files, ...build } = await inspectKernel();
    print({ ...build, filesVerified: files.length, runtime: { node: process.version, platform: process.platform, arch: process.arch } });
  });
program.command('web').description('Open a loopback workbench for compiling manifests and generating packages')
  .option('--port <number>', 'Local port, or 0 for an available port', value => z.coerce.number().int().min(0).max(65535).parse(value), 8787)
  .option('--output <directory>', 'Parent directory for new wrapper packages', 'output/workbench')
  .action(async options => {
    const { startWorkbench } = await import('./workbench.js');
    const app = await startWorkbench(options.port, options.output);
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try {
      print(program.opts().json ? { url: app.url, outputRoot: resolve(options.output) } : `EverythingACP workbench: ${app.url}`);
      await stopped;
    } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); await app.close(); }
  });
program.command('wrap <target>').description('Analyze a target and generate an independent ACP wrapper (never overwrites)')
  .requiredOption('--out <directory>', 'New wrapper directory')
  .option('--name <name>', 'Wrapper name')
  .option('--type <type>', 'recipe, jsonl, command, http, pty, browser, desktop, acp, claude or module')
  .option('--args <json>', 'Exact argv array as JSON; no shell parsing')
  .option('--input <kind>', 'stdin or argument (use {prompt} in --args)')
  .option('--output <kind>', 'text, json or ndjson')
  .option('--text-path <path>', 'JSON output field, such as message.text')
  .option('--model <model>', 'Model name for an OpenAI-compatible HTTP endpoint')
  .option('--manifest <path>', 'Use an existing EACP adapter manifest')
  .option('--openapi', 'Import an OpenAPI 3 JSON interface (local .json files auto-detect)')
  .option('--openapi-sha256 <digest>', 'Require an exact SHA-256 match for the imported OpenAPI document')
  .option('--operation <id>', 'Select an OpenAPI operationId or METHOD /path')
  .option('--prompt-field <pointer>', 'OpenAPI request field mapped to the prompt')
  .option('--bind <json>', 'OpenAPI request constants as a JSON object keyed by field pointers (no credentials)')
  .option('--job <file>', 'Owner-supplied OpenAPI job bindings, poll states and final result mapping (JSON file)')
  .option('--reply-path <pointer>', 'JSON Pointer to an arbitrary REST response text field')
  .option('--base-url <url>', 'Override the OpenAPI server URL')
  .option('--request <json>', 'Structured generic REST body template; use {"$eacp":"prompt"} for the input')
  .option('--peers <path>', 'Add a peer allowlist and enable provider-independent task delegation')
  .action(async (target, options) => {
    const args = options.args ? z.array(z.string()).parse(JSON.parse(options.args)) : undefined;
    if (options.type && !['recipe', 'jsonl', 'claude', 'command', 'http', 'pty', 'browser', 'desktop', 'acp', 'module'].includes(options.type)) throw new Error('Unknown adapter type.');
    if (options.input && !['stdin', 'argument'].includes(options.input)) throw new Error('Input must be stdin or argument.');
    if (options.output && !['text', 'json', 'ndjson'].includes(options.output)) throw new Error('Output must be text, json or ndjson.');
    // Parse the raw manifest here: paths are resolved inside the generated package at runtime.
    const manifest = options.manifest ? parseManifest(await readManifestDocument(resolve(options.manifest))) : undefined;
    print(await wrap(target, { out: options.out, ...(options.name ? { name: options.name } : {}),
      ...(options.type ? { type: options.type as Manifest['type'] } : {}), ...(args ? { args } : {}),
      ...(options.input ? { input: options.input } : {}), ...(options.output ? { output: options.output } : {}),
      ...(options.textPath ? { textPath: options.textPath } : {}), ...(options.model ? { model: options.model } : {}),
      ...(manifest ? { manifest, assetRoot: dirname(resolve(options.manifest)) } : {}),
      ...(options.openapi ? { openapi: true } : {}), ...(options.operation ? { operation: options.operation } : {}),
      ...(options.openapiSha256 !== undefined ? {openapiSha256:options.openapiSha256} : {}),
      ...(options.promptField !== undefined ? { promptField: options.promptField } : {}), ...(options.replyPath !== undefined ? { replyPath: options.replyPath } : {}),
      ...(options.bind !== undefined ? { bindings: JSON.parse(options.bind) } : {}),
      ...(options.job !== undefined ? { job: JSON.parse(await readFile(resolve(options.job), 'utf8')) } : {}),
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}), ...(options.request ? { requestBody: JSON.parse(options.request) } : {}),
      ...(options.peers ? { links: linksSchema.parse(JSON.parse(await readFile(options.peers, 'utf8'))) } : {}),
    }));
  });
program.command('verify <wrapper>').description('Check a generated wrapper; only --prompt calls its real backend')
  .option('--bin <name>', 'Select a declared package command when the wrapper has multiple entries')
  .option('--expect-agent <name>', 'Require this exact reported ACP agent name before opening a session')
  .option('--record-sha256 <digest>', 'Check managed package files against a saved record digest before launching the wrapper')
  .option('--prompt <text>', 'Run a real prompt (may consume provider quota)')
  .option('--expect <text>', 'Require this substring in the real response')
  .option('--approve', 'Allow permission requests during this explicit verification')
  .option('--cwd <directory>', 'Task directory; defaults to an isolated temporary directory')
  .option('--timeout <ms>', 'Bound total verification time', value => z.coerce.number().int().min(100).max(3_600_000).parse(value))
  .option('--report <path>', 'Reserve a new report destination before starting verification')
  .action(async (directory, options) => {
    const controller = new AbortController();
    let signalExit: number | undefined;
    const stop = (code: number) => { signalExit ??= code; controller.abort(); };
    const interrupt = () => stop(130), terminate = () => stop(143);
    process.once('SIGINT',interrupt); process.once('SIGTERM',terminate);
    try {
      const result = await verify(directory, { ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
        ...(options.bin !== undefined ? { bin:options.bin } : {}),
        ...(options.expectAgent !== undefined ? {expectAgent:options.expectAgent} : {}),
        ...(options.report !== undefined ? {reportPath:options.report} : {}),
        ...(options.recordSha256 !== undefined ? {recordSha256:options.recordSha256} : {}),
        ...(options.expect !== undefined ? { expect: options.expect } : {}), ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.timeout ? { timeoutMs: options.timeout } : {}), approve: Boolean(options.approve), signal:controller.signal });
      print(result); if (!result.ok) process.exitCode = result.errorKind === 'cancelled' ? signalExit ?? 1 : 1;
    } finally { process.off('SIGINT',interrupt); process.off('SIGTERM',terminate); }
  });
program.command('list-bins <wrapper>').description('List declared wrapper commands without loading their code')
  .option('--limit <count>', 'Page size (1-200, default 50)', value => z.coerce.number().int().min(1).max(200).parse(value))
  .option('--after <name>', 'Start after this command name in sorted order')
  .action(async (directory,options) => print(await listPackageEntries(directory,options)));
program.command('check-package <directory>').description('Compare a generated wrapper to its offline build record without running it')
  .option('--record-sha256 <digest>', 'Require a previously saved digest of the wrapper build record')
  .action(async (directory,options) => { const result = await checkWrapper(directory,options); print(result); if (!result.ok) process.exitCode = 1; });
program.command('recover-report <report>').description('Recover a completed, unpublished verification report without running its task')
  .requiredOption('--out <path>', 'New file for an independent verified copy')
  .action(async (path,options) => print(await recoverVerificationReport(path,options.out)));
program.command('serve <manifest>').description('Run an adapter as a stdio ACP agent; stdout is protocol-only')
  .option('--stdio', 'Use stdio transport (default)')
  .action(async path => { await serve(await readManifest(resolve(path))); });

program.command('token <file>').description('Create a private access-token file for a node; never overwrites or prints the token')
  .action(async file => {
    const path = resolve(file); await mkdir(dirname(path), { recursive: true });
    await writeFile(path, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
    print({ tokenFile: path });
  });

program.command('host <manifest>').description('Host any wrapper as an authenticated network ACP node (loopback by default)')
  .option('--host <address>', 'Bind address; non-loopback requires --allow-remote', '127.0.0.1')
  .option('--port <number>', 'TCP port, or 0 for an available port', value => z.coerce.number().int().min(0).max(65535).parse(value), 8765)
  .option('--root <directory>', 'Server-owned task workspace; remote clients cannot select another directory', process.cwd())
  .option('--receipt-store <directory>', 'Retain task statuses across host restarts in a private local directory')
  .option('--token-env <name>', 'Environment variable holding the node access token')
  .option('--token-file <path>', 'Private token file, created with the token command')
  .option('--allow-remote', 'Explicitly permit listening beyond loopback; use TLS on untrusted networks')
  .option('--public-origin <url>', 'Advertised origin when operating behind an authenticated TLS proxy')
  .action(async (path, options) => {
    if (options.tokenEnv && options.tokenFile) throw new Error('Choose --token-env or --token-file, not both.');
    let token: string | undefined;
    if (options.tokenFile) {
      const info = await stat(options.tokenFile);
      if (process.platform !== 'win32' && (info.mode & 0o077)) throw new Error('Token file must not be accessible to other users (chmod 600).');
      token = (await readFile(options.tokenFile, 'utf8')).trim();
    } else token = process.env[options.tokenEnv ?? 'EACP_TOKEN'];
    if (!token) throw new Error('Provide a node token using EACP_TOKEN, --token-env or --token-file.');
    const node = await hostAgent(await readManifest(resolve(path)), { token, workspaceRoot: options.root,
      ...(options.receiptStore !== undefined ? { receiptStore: options.receiptStore } : {}),
      host: options.host, port: options.port, allowRemote: Boolean(options.allowRemote), ...(options.publicOrigin ? { publicOrigin: options.publicOrigin } : {}) });
    print({ url: node.url, protocol: 'acp-v1', transport: 'experimental-streamable-http', authentication: 'bearer-token', workspaceLocked: true });
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
    try { await stopped; } finally { await node.close(); process.off('SIGTERM', stop); process.off('SIGINT', stop); }
  });

program.command('connect <url>').description('Expose a network peer as a local stdio ACP agent for existing clients')
  .option('--token-env <name>', 'Environment variable containing the peer token', 'EACP_TOKEN')
  .action(async (url, options) => { await connectRemoteStdio(peerSchema.parse({ id: 'remote', url, tokenEnv: options.tokenEnv })); });
program.command('card <url>').description('Read an authenticated network node capability card')
  .option('--token-env <name>', 'Environment variable containing the peer token', 'EACP_TOKEN')
  .action(async (url, options) => print(await discoverPeer(peerSchema.parse({ id: 'remote', url, tokenEnv: options.tokenEnv }))));
program.command('receipt <url> <file>').description('Read the original node\'s task status without resending a prompt')
  .option('--token-env <name>', 'Environment variable containing the peer token', 'EACP_TOKEN')
  .action(async (url, file, options) => {
    const info = await stat(file);
    if (!info.isFile() || info.size > 2048) throw new Error('Expected a small task receipt file.');
    const receipt = receiptFile.parse(JSON.parse(await readFile(file, 'utf8')));
    print(await lookupTaskReceipt(peerSchema.parse({ id: 'remote', url, tokenEnv: options.tokenEnv }), receipt));
  });
program.command('call <url>').description('Call a network peer without requiring a local editor or provider-specific SDK')
  .requiredOption('--prompt <text>', 'Task to send')
  .option('--token-env <name>', 'Environment variable containing the peer token', 'EACP_TOKEN')
  .option('--approve', 'Authorize this explicit task and forwarded tool/peer permission requests')
  .option('--expect-agent <name>', 'Require this exact reported name before reserving a remote task session')
  .option('--verbatim-peer-result', 'Require an actual peer call and return its observed result without a source-model rewrite')
  .option('--receipt <new-file>', 'Save a private status receipt before submitting the prompt; never overwrites')
  .option('--timeout <ms>', 'Task time limit', value => z.coerce.number().int().min(100).max(3_600_000).parse(value), 120_000)
  .action(async (url, options) => {
    const result = await callRemote(peerSchema.parse({ id: 'remote', url, tokenEnv: options.tokenEnv,
      ...(options.expectAgent !== undefined ? {expectAgent:options.expectAgent} : {}) }), {
      prompt: options.prompt, signal: AbortSignal.timeout(options.timeout),
      ...(options.verbatimPeerResult ? { resultMode: 'passthrough' } : {}),
      ...(options.receipt ? { onReceipt: (receipt: TaskReceipt) => writeFile(resolve(options.receipt), JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600, flush: true }) } : {}),
      permission: async (_tool, choices = []) => {
        const option = choices.find(option => option.kind === (options.approve ? 'allow_once' : 'reject_once'));
        return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
      },
    });
    print(result); if (result.stopReason !== 'end_turn') process.exitCode = 1;
  });
program.command('desktop-inspect <bundle-id>').description('Read the target app accessibility tree (requires macOS permission)')
  .action(async bundleId => print(await desktopAction(parseManifest({ schemaVersion: 1, id: 'inspect', name: 'Inspect', type: 'desktop', bundleId,
    input: { role: 'AXTextArea' }, submit: { role: 'AXButton' }, response: { role: 'AXStaticText' }, done: { role: 'AXButton' }, newSession: { role: 'AXButton' } }) as Extract<Manifest, { type: 'desktop' }>, 'snapshot')));

try { await program.parseAsync(); }
catch (error) {
  if (error instanceof CommanderError && ['commander.helpDisplayed', 'commander.help', 'commander.version'].includes(error.code)) process.exitCode = 0;
  else {
    const message = error instanceof z.ZodError ? z.prettifyError(error) : error instanceof Error ? error.message : 'Command failed.';
    const output = program.opts().json ? JSON.stringify({ ok: false, error: { message } }) : `Error: ${message}`;
    (program.opts().json && !process.argv.includes('serve') && !process.argv.includes('connect') ? process.stdout : process.stderr).write(`${output}\n`);
    process.exitCode = 1;
  }
}
