import { access, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { runReadOnly } from './process.js';
import { describeOpenApi, readOpenApi } from './openapi.js';
import { inspectPythonSource, type PythonSource } from './python-source.js';

export interface Candidate {
  id: string;
  name: string;
  path: string;
  realPath: string;
  kind: 'command' | 'application';
  status: 'discovered';
  recommendation: string;
}

export function slug(value: string): string {
  const result = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return result || 'custom-agent';
}

export async function findCommand(name: string, searchPath = process.env.PATH ?? ''): Promise<string | undefined> {
  const choices = name.includes('/') ? [resolve(name)] : searchPath.split(delimiter).filter(Boolean).map(dir => join(dir, name));
  for (const path of choices) {
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch { /* Missing or inaccessible candidates are normal during discovery. */ }
  }
  return undefined;
}

const knownCommands = ['claude', 'codex', 'opencode', 'agy', 'agent', 'cursor-agent', 'gemini', 'copilot', 'aider', 'goose', 'qwen', 'kimi', 'ollama'];
const knownApps = /claude|chatgpt|codex|cursor|antigravity|qoder|deepseek|open.?agent|crab.?claw|windsurf|trae/i;

export async function scan(searchPath = process.env.PATH ?? '', appDirs = ['/Applications', join(homedir(), 'Applications')]): Promise<Candidate[]> {
  const found: Candidate[] = [], seen = new Set<string>();
  for (const name of knownCommands) {
    for (const dir of searchPath.split(delimiter).filter(Boolean)) {
      const path = await findCommand(join(dir, name));
      if (!path) continue;
      const canonical = await realpath(path);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      found.push({ id: slug(name), name, path, realPath: canonical, kind: 'command', status: 'discovered',
        recommendation: name === 'claude' ? 'claude' : ['opencode', 'agy'].includes(name) ? 'probe-acp' : 'analyze' });
    }
  }
  for (const dir of appDirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.name.endsWith('.app') || !knownApps.test(entry.name)) continue;
      const path = join(dir, entry.name), canonical = await realpath(path);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      found.push({ id: slug(entry.name.slice(0, -4)), name: entry.name, path, realPath: canonical,
        kind: 'application', status: 'discovered', recommendation: 'inspect-accessibility-or-api' });
    }
  }
  const usedIds = new Set<string>();
  for (const candidate of found) {
    if (usedIds.has(candidate.id)) candidate.id = `${candidate.id.slice(0, 50)}-${createHash('sha256').update(candidate.realPath).digest('hex').slice(0, 8)}`;
    usedIds.add(candidate.id);
  }
  return found;
}

export interface Analysis {
  target: string;
  kind: 'command' | 'source' | 'url' | 'application' | 'openapi';
  resolved?: string;
  help?: string;
  evidence: string[];
  suggestedType: string;
  launchArgs?: string[];
  python?: PythonSource;
  nativeAcp?: { status: 'candidate' | 'not-detected'; checked: string[][]; note: string };
}

function directAcp(help: string): string[] | undefined {
  if (/^\s+acp\s/m.test(help)) return ['acp'];
  const flag = help.match(/^\s+(--(?:experimental-)?acp)(?:\s|[=,])/m)?.[1];
  return flag ? [flag] : undefined;
}

function protocolSubcommands(help: string): string[] {
  const section = help.split(/(?:Available subcommands|Commands):\s*\n/i)[1];
  if (!section) return [];
  return [...section.matchAll(/^\s{2,}(agent|stdio|serve|rpc)\s+/gm)].map(match => match[1]!).slice(0, 4);
}

export async function analyze(target: string): Promise<Analysis> {
  if (/^https?:\/\//i.test(target)) {
    const url = new URL(target);
    if (url.username || url.password) throw new Error('Do not put credentials in target URLs.');
    return { target, kind: 'url', suggestedType: url.pathname.endsWith('/chat/completions') ? 'http' : 'browser',
      evidence: ['URL supplied. No network request or model call was made.'] };
  }
  const info = await stat(resolve(target)).catch(() => undefined);
  let python: PythonSource | undefined;
  if (info?.isDirectory() || (info?.isFile() && ['pyproject.toml', 'entry_points.txt'].includes(basename(target)))) {
    python = await inspectPythonSource(target);
    if (python && (info.isFile() || basename(resolve(target)).endsWith('.dist-info'))) return { target, resolved: resolve(target), kind: 'source', suggestedType: 'module', python,
      evidence: [python.entries.length ? 'Declared Python command entries found. No code was imported or executed.' : 'No static console script entries found.',
        'These declarations do not establish an ACP interface or prompt/completion semantics. Provide an observed mapping.'] };
  }
  if (info?.isFile() && /\.json$/i.test(target)) {
    const value = await readOpenApi(resolve(target));
    if (value && typeof value === 'object' && Object.hasOwn(value, 'openapi')) {
      return { target, resolved: resolve(target), kind: 'openapi', suggestedType: 'recipe', evidence: describeOpenApi(value).map(operation => `${operation.operation}: ${operation.method} ${operation.path}`) };
    }
    return { target, resolved: resolve(target), kind: 'source', suggestedType: 'module', evidence: ['JSON input without an OpenAPI interface. Provide an adapter manifest or inspect its owning source.'] };
  }
  if (info?.isDirectory()) {
    const path = resolve(target);
    if (path.endsWith('.app')) return { target, resolved: path, kind: 'application', suggestedType: 'desktop', evidence: ['macOS application bundle. Accessibility selectors require inspection.'] };
    const entries = (await readdir(path)).filter(n => !n.startsWith('.')).slice(0, 100);
    const evidence = [`Top-level entries: ${entries.join(', ')}`];
    for (const file of ['package.json', 'pyproject.toml', 'Cargo.toml', 'README.md']) {
      if (file === 'pyproject.toml' && python) continue;
      const body = await readFile(join(path, file), 'utf8').catch(() => undefined);
      if (body) evidence.push(`${file}:\n${body.slice(0, 12_000)}`);
    }
    if (python) evidence.push('Static Python entry declarations do not establish ACP support or prompt/completion mappings.');
    return { target, resolved: path, kind: 'source', suggestedType: 'module', evidence, ...(python ? { python } : {}) };
  }
  const path = await findCommand(target);
  if (!path) throw new Error(`Cannot find executable, directory, application or URL: ${target}`);
  const result = await runReadOnly(path, ['--help'], process.cwd());
  const help = `${result.stdout}\n${result.stderr}`.trim();
  const name = basename(path);
  const checked = [['--help']];
  let launchArgs = directAcp(help);
  if (!launchArgs) {
    for (const subcommand of protocolSubcommands(help)) {
      const args = [subcommand, '--help']; checked.push(args);
      const nested = await runReadOnly(path, args, process.cwd());
      const nestedHelp = nested.stdout + '\n' + nested.stderr;
      const inner = directAcp(nestedHelp);
      if (inner) { launchArgs = [subcommand, ...inner]; break; }
      if (/ACP|Agent Client Protocol/i.test(help + nestedHelp) && protocolSubcommands(nestedHelp).includes('stdio')) {
        const deeper = [subcommand, 'stdio', '--help']; checked.push(deeper);
        const stdio = await runReadOnly(path, deeper, process.cwd());
        if (stdio.code === 0 && /stdio|standard input|stdin/i.test(stdio.stdout + stdio.stderr)) { launchArgs = [subcommand, 'stdio']; break; }
      }
    }
  }
  const suggestedType = /Claude Code/.test(help) && /stream-json/.test(help) ? 'claude'
    : launchArgs ? 'acp' : 'command';
  return { target, resolved: path, kind: 'command', help, suggestedType,
    ...(launchArgs ? { launchArgs } : {}),
    nativeAcp: { status: launchArgs ? 'candidate' : 'not-detected', checked,
      note: launchArgs ? 'Advertised protocol entrypoint found. Validate the ACP handshake before claiming native support.' : 'No entrypoint found in these bounded help checks. This is not proof of absence.' },
    evidence: [`Executable resolves to ${await realpath(path)}`, `--help exit status: ${result.code}`, `Command name: ${name}`] };
}
