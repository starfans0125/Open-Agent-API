import { constants } from 'node:fs';
import { access, link, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AdapterError } from '../types.js';

const builds = new Map<string, Promise<string>>();
const hasCode = (error: unknown, code: string) => (error as NodeJS.ErrnoException)?.code === code;

async function executable(path: string): Promise<boolean> {
  const info = await lstat(path).catch(error => { if (hasCode(error, 'ENOENT')) return undefined; throw error; });
  if (!info) return false;
  if (info.isFile() && info.size > 0 && await access(path, constants.X_OK).then(() => true, () => false)) return true;
  throw new AdapterError('helper_build', 'Expected a non-empty executable desktop helper. No existing file was replaced.');
}

async function publish(cache: string, compile: (output: string) => Promise<void>): Promise<string> {
  await mkdir(cache, {recursive:true});
  if (!(await lstat(cache)).isDirectory()) throw new AdapterError('helper_build', 'Expected a desktop helper cache directory, not a link.');
  const name = 'everything-acp-ax', binary = join(cache, name);
  if (await executable(binary)) return binary;
  const staging = await mkdtemp(join(cache, '.compile-')), output = join(staging, name);
  try {
    await compile(output);
    if (!await executable(output)) throw new AdapterError('helper_build', 'Compiler did not produce a desktop helper.');
    // Multiple wrappers can compile the same build. Publish once, never replace a winner.
    try { await link(output, binary); }
    catch (error) { if (!hasCode(error, 'EEXIST') || !await executable(binary)) throw error; }
    return binary;
  } finally { await rm(staging, {recursive:true,force:true}); }
}

export async function cachedDesktopHelper(cache: string, compile: (output: string) => Promise<void>): Promise<string> {
  const active = builds.get(cache);
  if (active) return active;
  const build = publish(cache, compile);
  builds.set(cache, build);
  try { return await build; } finally { builds.delete(cache); }
}
