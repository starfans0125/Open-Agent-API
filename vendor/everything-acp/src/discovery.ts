import { access, readdir, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { runReadOnly } from './process.js';
import { describeOpenApi, loadOpenApi, type OpenApiIdentity } from './openapi.js';
import { inspectPythonSource, type PythonSource } from './python-source.js';
import { helpInterface, type HelpDeclaration } from './help-interface.js';
import { previewSource, type SourcePreview } from './source-preview.js';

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
  sourcePreview?: SourcePreview;
  openapiDocument?: OpenApiIdentity;
  nativeAcp?: { status: 'candidate' | 'not-detected'; checked: string[][]; note: string; declaration?: HelpDeclaration & { probe: string[] } };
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
    const {value,identity} = await loadOpenApi(resolve(target));
    if (value && typeof value === 'object' && Object.hasOwn(value, 'openapi')) {
      return { target, resolved: resolve(target), kind: 'openapi', suggestedType: 'recipe', openapiDocument:identity,
        evidence: describeOpenApi(value).map(operation => `${operation.operation}: ${operation.method} ${operation.path}`) };
    }
    return { target, resolved: resolve(target), kind: 'source', suggestedType: 'module', evidence: ['JSON input without an OpenAPI interface. Provide an adapter manifest or inspect its owning source.'] };
  }
  if (info?.isDirectory()) {
    const path = resolve(target);
    if (path.endsWith('.app')) return { target, resolved: path, kind: 'application', suggestedType: 'desktop', evidence: ['macOS application bundle. Accessibility selectors require inspection.'] };
    const {sourcePreview,evidence} = await previewSource(path);
    if (python) evidence.push('Static Python entry declarations do not establish ACP support or prompt/completion mappings.');
    return { target, resolved: path, kind: 'source', suggestedType: 'module', evidence, sourcePreview, ...(python ? { python } : {}) };
  }
  const path = await findCommand(target);
  if (!path) throw new Error(`Cannot find executable, directory, application or URL: ${target}`);
  const name = basename(path);
  const checked: string[][] = [], statuses: string[] = [];
  const probe = async (args: string[]) => {
    checked.push(args);
    const result = await runReadOnly(path, args, process.cwd());
    statuses.push(`${args.join(' ')} exit status: ${result.code ?? 'signal'}`);
    return { args, text: result.stdout + '\n' + result.stderr, parsed: result.code === 0 ? helpInterface(result.stdout,result.stderr) : undefined };
  };
  const root = await probe(['--help']);
  let launchArgs = root.parsed?.direct ? [root.parsed.direct.name] : undefined;
  let declaration = root.parsed?.direct ? {...root.parsed.direct.row.declaration,probe:root.args} : undefined;
  if (root.parsed && !launchArgs) {
    for (const [subcommand,entry] of root.parsed.commands) {
      if (!['agent','stdio','serve','rpc'].includes(subcommand)) continue;
      const nested = await probe([subcommand, '--help']);
      if (!nested.parsed) continue;
      const inner = nested.parsed.direct;
      if (inner) { launchArgs = [subcommand,inner.name]; declaration = {...inner.row.declaration,probe:nested.args}; break; }
      const transport = nested.parsed.commands.get('stdio');
      if (transport && /^stdio(?: \[options\])?$/.test(transport.declaration.syntax) &&
        /\b(?:ACP|Agent Client Protocol)\b/i.test([root.parsed.intro,entry.description,nested.parsed.intro,transport.description].join('\n'))) {
        const stdio = await probe([subcommand, 'stdio', '--help']);
        if (stdio.parsed && /\b(?:stdio|standard input|stdin)\b/i.test(stdio.parsed.intro)) {
          launchArgs = [subcommand,'stdio']; declaration = {...transport.declaration,probe:nested.args}; break;
        }
      }
    }
  }
  const suggestedType = root.parsed?.claude ? 'claude'
    : launchArgs ? 'acp' : 'command';
  return { target, resolved: path, kind: 'command', help:root.text.trim(), suggestedType,
    ...(launchArgs ? { launchArgs } : {}),
    nativeAcp: { status: launchArgs ? 'candidate' : 'not-detected', checked, ...(declaration ? {declaration} : {}),
      note: launchArgs ? 'Advertised protocol entrypoint found. Validate the ACP handshake before claiming native support.' : 'No entrypoint found in these bounded help checks. This is not proof of absence.' },
    evidence: [`Executable resolves to ${await realpath(path)}`, ...statuses, `Command name: ${name}`] };
}
