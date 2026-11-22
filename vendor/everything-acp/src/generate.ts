import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile, chmod } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { analyze, slug, type Analysis } from './discovery.js';
import { parseManifest, type Manifest } from './manifest.js';
import { importOpenApi, readOpenApi, type OpenApiJob } from './openapi.js';
import type { Links } from './recipe-schema.js';
import { inspectKernel } from './kernel.js';
import { inspectPythonSource } from './python-source.js';

export interface WrapOptions {
  out: string;
  name?: string;
  type?: Manifest['type'];
  args?: string[];
  model?: string;
  input?: 'stdin' | 'argument';
  output?: 'text' | 'json' | 'ndjson';
  textPath?: string;
  manifest?: Manifest;
  assetRoot?: string;
  openapi?: boolean;
  operation?: string;
  promptField?: string;
  bindings?: Record<string, unknown>;
  job?: OpenApiJob;
  replyPath?: string;
  baseUrl?: string;
  requestBody?: unknown;
  links?: Links;
}

async function copyAssets(config: Manifest, assetRoot: string, destination: string): Promise<void> {
  const root = await realpath(assetRoot);
  async function validateTree(path: string): Promise<void> {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error('Package assets must not contain symbolic links.');
    if (info.isDirectory()) {
      for (const child of await readdir(path)) await validateTree(join(path, child));
    } else if (!info.isFile()) throw new Error('Package assets must contain only files and directories.');
  }
  const assets: string[] = [];
  if (config.type === 'module') assets.push(config.module);
  if ('command' in config && config.command.startsWith('.')) assets.push(config.command);
  if ('args' in config) for (const arg of config.args) if (arg.startsWith('{wrapper}/')) assets.push(arg.slice('{wrapper}/'.length));
  if (config.type === 'recipe' && config.transport.kind === 'command') {
    if (config.transport.command.startsWith('.')) assets.push(config.transport.command);
    for (const arg of config.transport.args) if (arg.startsWith('{wrapper}/')) assets.push(arg.slice('{wrapper}/'.length));
    for (const step of [config.open?.request, config.request, config.poll?.request, config.cancel, config.close]) {
      for (const arg of step?.args ?? []) if (arg.startsWith('{wrapper}/')) assets.push(arg.slice('{wrapper}/'.length));
    }
  }
  for (const asset of new Set(assets)) {
    const target = resolve(root, asset);
    const rel = relative(root, target);
    if (isAbsolute(asset)) {
      if (config.type === 'module') throw new Error('Module paths must be package-relative; use --manifest next to the module.');
      continue;
    }
    if (!rel || rel.startsWith('..') || ['runtime', 'bin', 'package.json', 'package-lock.json', 'kernel.json', 'adapter.json', 'client.json'].includes(rel.split('/')[0]!)) {
      throw new Error(`Asset must be a non-reserved file under the manifest directory: ${asset}`);
    }
    const actual = await realpath(target);
    if (relative(root, actual).startsWith('..')) throw new Error('Package assets may not link outside the manifest directory.');
    await validateTree(target);
    await mkdir(dirname(resolve(destination, rel)), { recursive: true });
    await cp(actual, resolve(destination, rel), { recursive: true, errorOnExist: true, force: false });
  }
}

function inferredManifest(analysis: Analysis, options: WrapOptions): Manifest {
  const id = slug(options.name ?? analysis.target.split('/').filter(Boolean).pop() ?? 'custom-agent');
  const type = options.type ?? (options.requestBody !== undefined ? 'recipe' : analysis.suggestedType);
  const base = { schemaVersion: 1, id, name: options.name ?? id, source: analysis.target };
  const command = analysis.resolved ?? analysis.target;
  const args = options.args ?? [];
  if (type === 'jsonl') throw new Error('Native JSONL requires explicit request/event mappings. Provide --manifest rather than guessing a completion event.');
  if (type === 'recipe') {
    if (analysis.kind !== 'url') throw new Error('Use --manifest for command recipes, or --openapi to import an interface description.');
    const url = new URL(analysis.target);
    return parseManifest({ ...base, type, status: options.replyPath !== undefined && options.requestBody !== undefined ? 'ready' : 'draft',
      transport: { kind: 'http', baseUrl: url.origin },
      request: { method: 'POST', path: url.pathname + url.search, body: options.requestBody ?? { input: { $eacp: 'prompt' } } },
      response: { textPath: options.replyPath ?? '/CONFIGURE_RESPONSE' },
    });
  }
  if (type === 'claude') return parseManifest({ ...base, type, command, args });
  if (type === 'acp') return parseManifest({ ...base, type, command, args: options.args ?? analysis.launchArgs ?? ['acp'] });
  if (type === 'http') return parseManifest({ ...base, type, url: analysis.target,
    model: options.model ?? 'CONFIGURE_MODEL', apiKeyEnv: 'EACP_API_KEY', status: options.model ? 'ready' : 'draft' });
  if (type === 'command') return parseManifest({ ...base, type, command, args,
    input: options.input ?? (args.some(arg => arg.includes('{prompt}')) ? 'argument' : 'stdin'),
    output: options.output ?? 'text', ...(options.textPath ? { textPath: options.textPath } : {}),
    status: options.type === 'command' ? 'ready' : 'draft' });
  if (type === 'pty') return parseManifest({ ...base, type, command, args, status: 'draft',
    readyPattern: 'CONFIGURE_READY_PATTERN', donePattern: 'CONFIGURE_DONE_PATTERN' });
  if (type === 'browser') return parseManifest({ ...base, type, url: analysis.target, status: 'draft',
    inputSelector: 'CONFIGURE_INPUT', responseSelector: 'CONFIGURE_RESPONSE', doneSelector: 'CONFIGURE_DONE' });
  if (type === 'desktop') return parseManifest({ ...base, type, bundleId: 'CONFIGURE_BUNDLE_ID', status: 'draft',
    input: { identifier: 'CONFIGURE_INPUT' }, submit: { identifier: 'CONFIGURE_SUBMIT' },
    response: { identifier: 'CONFIGURE_RESPONSE' }, done: { identifier: 'CONFIGURE_DONE' }, newSession: { identifier: 'CONFIGURE_NEW_SESSION' } });
  return parseManifest({ ...base, type: 'module', module: './adapter.mjs', status: 'draft' });
}

export async function wrap(target: string, options: WrapOptions): Promise<{ directory: string; manifest: Manifest; entry: string; status: string }> {
  const fromOpenApi = options.openapi || (!options.manifest && !options.type && /\.json$/i.test(target) && !/^https?:/.test(target));
  if (options.bindings !== undefined && (!fromOpenApi || options.manifest || options.requestBody !== undefined)) {
    throw new Error('--bind is only for OpenAPI imports, not --manifest or --request mappings.');
  }
  if (options.job !== undefined && (!fromOpenApi || options.manifest || options.type || options.requestBody !== undefined)) {
    throw new Error('--job is only for an OpenAPI import; use a full manifest for other interfaces.');
  }
  const analysis = options.manifest || fromOpenApi ? { target, kind: 'source' as const,
    evidence: [fromOpenApi ? 'OpenAPI interface imported; no model call was made.' : 'User supplied adapter manifest.'], suggestedType: options.manifest?.type ?? 'recipe' } : await analyze(target);
  if (options.manifest && !/^https?:/i.test(target)) {
    const python = await inspectPythonSource(target);
    if (python) Object.assign(analysis, { python });
  }
  let config = parseManifest(options.manifest ?? (fromOpenApi ? importOpenApi(await readOpenApi(target), target, {
    id: slug(options.name ?? 'imported-agent'), name: options.name ?? 'Imported Agent',
    ...(options.operation ? { operation: options.operation } : {}), ...(options.promptField !== undefined ? { promptField: options.promptField } : {}),
    ...(options.bindings !== undefined ? { bindings: options.bindings } : {}),
    ...(options.job !== undefined ? { job: options.job } : {}),
    ...(options.replyPath !== undefined ? { replyPath: options.replyPath } : {}), ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
  }) : inferredManifest(analysis, options)));
  if (options.links) config = parseManifest({ ...config, links: options.links });
  const out = resolve(options.out);
  const staging = `${out}.building-${randomUUID()}`;
  const runtime = dirname(fileURLToPath(import.meta.url));
  const build = await inspectKernel(runtime);
  // Reserve the destination first; never replace an existing wrapper or the user's work.
  await mkdir(dirname(out), { recursive: true });
  await mkdir(out);
  try {
    await mkdir(staging);
    await cp(runtime, join(staging, 'runtime'), { recursive: true, filter: source => source !== join(runtime, 'native/.cache') && !source.startsWith(join(runtime, 'native/.cache/')) });
    await inspectKernel(join(staging, 'runtime'));
    await mkdir(join(staging, 'bin'));
    const entryName = `${config.id}-acp.mjs`;
    const entry = join(out, 'bin', entryName);
    await writeFile(join(staging, 'bin', entryName), `#!/usr/bin/env node\nimport { readManifest } from '../runtime/manifest.js';\nimport { serve } from '../runtime/server.js';\nimport { fileURLToPath } from 'node:url';\ntry {\n  if (process.argv.includes('--help')) {\n    process.stdout.write(${JSON.stringify(`${config.name} ACP wrapper\nUsage: ${config.id}-acp [--stdio]\n`)});\n  } else {\n    await serve(await readManifest(fileURLToPath(new URL('../adapter.json', import.meta.url))));\n  }\n} catch (error) {\n  process.stderr.write('ACP wrapper failed: ' + (error?.message ?? 'Unknown error') + '\\n');\n  process.exitCode = 1;\n}\n`);
    await chmod(join(staging, 'bin', entryName), 0o755);
    const parentPackage = JSON.parse(await readFile(join(runtime, 'runtime-package.json'), 'utf8'));
    const optionalDependencies: Record<string, string> = {};
    if (config.type === 'pty') optionalDependencies['node-pty'] = parentPackage.optionalDependencies['node-pty'];
    if (config.type === 'browser') optionalDependencies.playwright = parentPackage.optionalDependencies.playwright;
    const packageJson = { name: `everything-acp-${config.id}`, version: parentPackage.version, private: true,
      type: 'module', engines: parentPackage.engines, bin: { [`${config.id}-acp`]: `bin/${entryName}` },
      scripts: { verify: 'node runtime/cli.js verify .', host: 'node runtime/cli.js host adapter.json', postinstall: 'node runtime/install.mjs' }, dependencies: parentPackage.dependencies, optionalDependencies,
      ...(config.type === 'pty' ? { allowScripts: { 'node-pty@1.1.0': true } } : {}),
    };
    await writeFile(join(staging, 'package.json'), JSON.stringify(packageJson, null, 2) + '\n');
    const lock = JSON.parse(await readFile(join(runtime, 'runtime-lock.json'), 'utf8'));
    lock.name = packageJson.name; lock.version = packageJson.version;
    lock.packages[''] = { name: packageJson.name, version: packageJson.version, hasInstallScript: true,
      engines: packageJson.engines, bin: packageJson.bin, dependencies: packageJson.dependencies, optionalDependencies };
    await writeFile(join(staging, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
    await writeFile(join(staging, 'kernel.json'), JSON.stringify({ grammarVersion: build.grammarVersion,
      kernelFingerprint: build.kernelFingerprint, artifactFingerprint: build.artifactFingerprint }, null, 2) + '\n');
    await writeFile(join(staging, 'adapter.json'), JSON.stringify(config, null, 2) + '\n');
    await writeFile(join(staging, 'analysis.json'), JSON.stringify(analysis, null, 2) + '\n');
    await writeFile(join(staging, 'client.json'), JSON.stringify({ command: process.execPath, args: [entry, '--stdio'], env: {} }, null, 2) + '\n');
    await writeFile(join(staging, 'README.md'), `# ${config.name} ACP wrapper\n\nStatus: **${config.status}**. Generated is not the same as verified.\n\nInstall with \`npm ci --omit=dev\` to retain the frozen dependency graph. Register the command and args in \`client.json\` with your ACP client. No EverythingACP checkout is needed. \`node bin/${entryName} --stdio\` starts the agent. \`node runtime/cli.js kernel\` verifies its runtime fingerprint; see \`KERNEL.md\` for the grammar and acceptance boundary.\n\nRun \`npm run verify\` for an offline protocol check. Run \`npm run verify -- --prompt "Reply with OK" --expect OK\` to call the real backend (may consume quota). Permission requests are denied by verification unless \`--approve\` is supplied.\n\nEdit \`adapter.json\` for target details. A draft must be completed and set to \`ready\` before use. See \`GENERATE.md\` for the target-specific analysis workflow. Do not guess terminal markers or interface selectors.\n\nAuthentication belongs to the original agent or environment variables. Never put credentials in this package. Client configuration paths must be updated if you move the package.\n`);
    const guide = await readFile(join(runtime, 'GENERATE.md'), 'utf8');
    await writeFile(join(staging, 'GENERATE.md'), guide);
    await writeFile(join(staging, 'INTEROP.md'), await readFile(join(runtime, 'INTEROP.md'), 'utf8'));
    await writeFile(join(staging, 'KERNEL.md'), await readFile(join(runtime, 'KERNEL.md'), 'utf8'));
    if (options.assetRoot) await copyAssets(config, options.assetRoot, staging);
    if (config.type === 'module' && !options.manifest) {
      await writeFile(join(staging, 'adapter.mjs'), `// Implement the EACP Adapter v1 contract against the real target.\nexport async function createAdapterSession(config, session) {\n  return {\n    async run(turn) {\n      throw new Error('Adapter not implemented: analyze the target before enabling it.');\n    },\n    async close() {}\n  };\n}\n`);
    }
    const children = await readdir(staging);
    for (const child of children) await rename(join(staging, child), join(out, child));
    await rm(staging, { recursive: true });
    return { directory: out, manifest: config, entry, status: config.status };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    // Keep any partially generated destination for inspection, never delete user files.
    throw error;
  }
}
