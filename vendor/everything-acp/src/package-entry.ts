import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep, win32 } from 'node:path';
import { readRegularJson } from './file-integrity.js';
import { readManifest } from './manifest.js';
import { AdapterError } from './types.js';

export interface PackageEntry { name:string; path:string; selection:'manifest-id'|'explicit'|'single'|'aliases' }
export const generatedBinName = (id: string) => id+'-acp';
export function isBinName(name: unknown): name is string {
  return typeof name === 'string' && !!name && name === name.trim() && name !== '.' && name !== '..' && !/[\\/:\x00-\x1f\x7f]/.test(name);
}
function target(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[:\x00-\x1f\x7f]/.test(value) || win32.parse(value).root)
    throw new AdapterError('invalid_entrypoint','Expected a package-relative bin file.');
  const path = posix.normalize(value.replaceAll('\\','/'));
  if (path === '.' || path === '..' || path.startsWith('../') || path.endsWith('/')) throw new AdapterError('invalid_entrypoint','Expected a bin file inside the wrapper.');
  return path;
}

const metadataLimit = 1_000_000;
function declarations(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AdapterError('invalid_entrypoint','Expected package metadata.');
  const pkg = value as Record<string,unknown>;
  let bins: Map<string,unknown>;
  if (pkg.bin === undefined) return new Map<string,unknown>();
  if (typeof pkg.bin === 'string' && typeof pkg.name === 'string') {
    const command = pkg.name.startsWith('@') ? /^@[^/\\]+\/([^/]+)$/.exec(pkg.name)?.[1] : pkg.name;
    if (!isBinName(command)) throw new AdapterError('invalid_entrypoint','String-form bin requires a package command name.');
    bins = new Map([[command,pkg.bin]]);
  } else if (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) bins = new Map(Object.entries(pkg.bin));
  else throw new AdapterError('invalid_entrypoint','Expected a bin command map or a string-form bin with a package name.');
  for (const name of bins.keys()) if (!isBinName(name)) throw new AdapterError('invalid_entrypoint','Package declares an invalid bin name.');
  return bins;
}

function choose(bins: Map<string,unknown>, id: string, requested?: string): PackageEntry {
  if (!bins.size) throw new AdapterError('entrypoint_missing','Package does not declare a bin entrypoint.');
  if (requested !== undefined && !bins.has(requested)) throw new AdapterError('entrypoint_unknown','Requested --bin name is not declared by the package.');
  const preferred = generatedBinName(id), name = requested ?? (bins.has(preferred) ? preferred : [...bins.keys()].reduce((a,b) => a < b ? a : b));
  const path = target(bins.get(name));
  const selection = requested !== undefined ? 'explicit' : name === preferred ? 'manifest-id' : bins.size === 1 ? 'single' : 'aliases';
  if (selection === 'aliases') for (const other of bins.values()) if (target(other) !== path)
    throw new AdapterError('entrypoint_ambiguous','Multiple distinct package bin targets. Use list-bins and select a declared command with --bin.');
  return {name,path,selection};
}

export function selectPackageEntry(value: unknown, id: string, requested?: string): PackageEntry {
  return choose(declarations(value),id,requested);
}

/** Metadata inventory only: neither resolve bin targets nor import the package. */
export async function listPackageEntries(directory: string, options: {after?:string; limit?:number; signal?:AbortSignal} = {}) {
  const {after,signal} = options, limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Bin listing limit must be an integer from 1 to 200.');
  if (after !== undefined && !isBinName(after)) throw new Error('Expected a declared command name for --after.');
  signal?.throwIfAborted();
  const root = await realpath(directory), {id} = await readManifest(join(root,'adapter.json'),signal);
  const bins = declarations(await readRegularJson(join(root,'package.json'),metadataLimit,signal));
  const names = [...bins.keys()].sort(), start = after === undefined ? 0 : names.findIndex(name => name > after);
  const page = start < 0 ? [] : names.slice(start,start+limit);
  let defaultEntry: PackageEntry | null = null, selectionError: string | undefined;
  try { defaultEntry = choose(bins,id); }
  catch (error) { if (!(error instanceof AdapterError)) throw error; selectionError = error.kind; }
  const entries = page.map(name => {
    try { return {name,path:target(bins.get(name))}; }
    catch (error) { if (!(error instanceof AdapterError)) throw error; return {name,errorKind:error.kind}; }
  });
  signal?.throwIfAborted();
  return {adapterId:id,total:bins.size,defaultEntry,...(selectionError ? {selectionError} : {}),entries,
    ...(start >= 0 && start+page.length < names.length ? {nextAfter:page.at(-1)!} : {})};
}

export async function resolvePackageEntry(directory: string, id: string, requested?: string, signal?: AbortSignal) {
  try {
    const root = await realpath(directory);
    const entry = selectPackageEntry(await readRegularJson(join(root,'package.json'),metadataLimit,signal),id,requested);
    const file = await realpath(join(root,entry.path)), rel = relative(root,file);
    if (!rel || rel === '..' || rel.startsWith('..'+sep) || isAbsolute(rel) || !(await stat(file)).isFile())
      throw new AdapterError('invalid_entrypoint','Selected package bin must resolve to a regular file inside the wrapper.');
    signal?.throwIfAborted();
    return {entry,file};
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AdapterError) throw error;
    throw new AdapterError('invalid_entrypoint','Cannot read package metadata or resolve the selected bin file.');
  }
}
