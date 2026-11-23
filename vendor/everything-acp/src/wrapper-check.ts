import { lstat, opendir, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { decodeJson, fingerprintFile, readRegularBytes, readRegularJson } from './file-integrity.js';
import { compileManifest, inspectKernel, type KernelBuild } from './kernel.js';
import { MANIFEST_FILE_BYTES } from './manifest.js';

const receiptName = 'wrapper-build.json', maxEntries = 4096, receiptBytes = 4_000_000;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const packageRoots = ['bin','package.json','package-lock.json','kernel.json','analysis.json','client.json','README.md','GENERATE.md','INTEROP.md','KERNEL.md'];
const excluded = ['runtime','adapter.json',receiptName,'node_modules','.git'];
const reserved = new Set([...packageRoots,...excluded].map(s => s.toLowerCase()));
export const reservedAssetRoot = (name: string) => reserved.has(name.toLowerCase());

const hash = z.string().length(64).regex(/^[0-9a-f]+$/);
const validPath = (path: string) => path.length > 0 && path.length <= 4096 && path.split('/').every(part =>
  part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f\x7f]/.test(part) && !/[. ]$/.test(part) &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) && !excluded.includes(path.split('/')[0]!.toLowerCase());
const pathSchema = z.string().refine(validPath);
const entrySchema = z.discriminatedUnion('kind', [
  z.object({path:pathSchema, kind:z.literal('directory')}).strict(),
  z.object({path:pathSchema, kind:z.literal('file'), sha256:hash, executable:z.boolean()}).strict(),
]);
const receiptSchema = z.object({formatVersion:z.literal(1), configFingerprint:hash, artifactFingerprint:hash,
  entries:z.array(entrySchema).max(maxEntries)}).strict();
type Entry = z.infer<typeof entrySchema>;

async function names(directory: string, budget: number, signal?: AbortSignal) {
  const result: string[] = [];
  for await (const entry of await opendir(directory)) {
    signal?.throwIfAborted();
    if (result.length >= budget) throw new Error('Wrapper inventory exceeds the entry limit.');
    result.push(entry.name);
  }
  return result.sort();
}

function indexed(entries: Entry[]) {
  const byPath = new Map(entries.map(entry => [entry.path,entry]));
  if (byPath.size !== entries.length || packageRoots.some(path => byPath.get(path)?.kind !== (path === 'bin' ? 'directory' : 'file')))
    throw new Error('Invalid or incomplete wrapper inventory.');
  for (const entry of entries) {
    const slash = entry.path.lastIndexOf('/');
    if (slash >= 0 && byPath.get(entry.path.slice(0,slash))?.kind !== 'directory') throw new Error('Invalid wrapper inventory parent.');
  }
  return byPath;
}

async function configId(directory: string, signal?: AbortSignal) {
  return compileManifest(await readRegularJson(join(directory,'adapter.json'),MANIFEST_FILE_BYTES,signal)).configFingerprint;
}

/** Record only the finished staging area, never installed dependencies or external targets. */
export async function recordWrapper(directory: string, build: KernelBuild) {
  const entries: Entry[] = [];
  async function visit(path: string) {
    if (!validPath(path) || entries.length >= maxEntries) throw new Error('Unsupported path or too many entries in wrapper inventory.');
    const file = join(directory,path), info = await lstat(file);
    if (info.isDirectory()) {
      entries.push({path,kind:'directory'});
      for (const name of await names(file,maxEntries-entries.length)) await visit(path+'/'+name);
    } else entries.push({path,kind:'file',...await fingerprintFile(file)});
  }
  for (const path of await names(directory,maxEntries+2)) {
    if (path !== 'runtime' && path !== 'adapter.json') await visit(path);
  }
  indexed(entries);
  const receipt = {formatVersion:1,configFingerprint:await configId(directory),artifactFingerprint:build.artifactFingerprint,entries};
  const bytes = Buffer.from(JSON.stringify(receipt,null,2)+'\n');
  if (bytes.length > receiptBytes) throw new Error('Wrapper inventory exceeds the receipt size limit.');
  await writeFile(join(directory,receiptName),bytes,{flag:'wx'});
  return digest(bytes);
}

type Change = {path:string; status:'added'|'missing'|'modified'|'unreadable'};
const notFound = (e:unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Check a generated wrapper from a trusted installation, without loading any of its code. */
export async function checkWrapper(target: string, options: {recordSha256?: string; signal?:AbortSignal} = {}) {
  const {signal} = options;
  signal?.throwIfAborted();
  const pin = options.recordSha256;
  if (pin !== undefined && (typeof pin !== 'string' || pin.length !== 64 || /[^0-9a-f]/i.test(pin))) throw new Error('Expected a 64-digit hexadecimal wrapper record SHA-256 digest.');
  const directory = await realpath(target);
  if (!(await lstat(directory)).isDirectory()) throw new Error('Expected a wrapper directory.');
  let bytes: Buffer;
  try { bytes = await readRegularBytes(join(directory,receiptName),receiptBytes,signal); }
  catch (e) {
    signal?.throwIfAborted();
    if (notFound(e)) return {ok:false,status:'unrecorded' as const};
    throw new Error('Invalid or unreadable wrapper build record.');
  }
  const recordSha256 = digest(bytes);
  if (pin && pin.toLowerCase() !== recordSha256) return {ok:false,status:'record-mismatch' as const,expected:pin.toLowerCase(),recordSha256};
  let receipt: z.infer<typeof receiptSchema>;
  try { receipt = receiptSchema.parse(decodeJson(bytes)); }
  catch { throw new Error('Invalid or unreadable wrapper build record.'); }
  const expected = indexed(receipt.entries);
  const compare = async (wanted:string, read:()=>Promise<string>) => {
    try {
      const actual = await read();
      return {status:actual === wanted ? 'match' : 'modified',expected:wanted,actual};
    } catch { signal?.throwIfAborted(); return {status:'unverifiable',expected:wanted}; }
  };
  const configuration = await compare(receipt.configFingerprint,() => configId(directory,signal));
  const runtime = await compare(receipt.artifactFingerprint, async () => {
    const path = join(directory,'runtime');
    if (!(await lstat(path)).isDirectory()) throw new Error('Invalid runtime directory.');
    return (await inspectKernel(path,signal)).artifactFingerprint;
  });
  const distribution: Change[] = [], assets: Change[] = [];
  let visited = 0;
  async function visit(path: string, changes: Change[]) {
    signal?.throwIfAborted();
    if (++visited > 2*maxEntries) throw new Error('Wrapper check exceeds the entry limit.');
    const entry = expected.get(path), file = join(directory,path);
    if (!entry) { changes.push({path,status:'added'}); return; } // Never read unexpected content.
    let info;
    try { info = await lstat(file); }
    catch (error) { signal?.throwIfAborted(); changes.push({path,status:notFound(error) ? 'missing' : 'unreadable'}); return; }
    if (entry.kind === 'directory' && info.isDirectory()) {
      let actual: string[];
      try { actual = await names(file,2*maxEntries-visited,signal); }
      catch { signal?.throwIfAborted(); changes.push({path,status:'unreadable'}); return; }
      const children = new Set(actual);
      for (const name of childrenByParent.get(path) ?? []) children.add(name);
      for (const name of [...children].sort()) await visit(path+'/'+name,changes);
    } else if (entry.kind === 'file' && info.isFile()) {
      try {
        const actual = await fingerprintFile(file,signal);
        if (entry.sha256 !== actual.sha256 || entry.executable !== actual.executable) changes.push({path,status:'modified'});
      } catch { signal?.throwIfAborted(); changes.push({path,status:'unreadable'}); }
    } else changes.push({path,status:'modified'});
  }
  const childrenByParent = new Map<string,string[]>();
  for (const path of expected.keys()) {
    const slash = path.lastIndexOf('/'), parent = slash < 0 ? '' : path.slice(0,slash);
    if (!childrenByParent.has(parent)) childrenByParent.set(parent,[]);
    childrenByParent.get(parent)!.push(path.slice(slash+1));
  }
  for (const root of childrenByParent.get('') ?? []) await visit(root,packageRoots.includes(root) ? distribution : assets);
  signal?.throwIfAborted();
  const ok = configuration.status === 'match' && runtime.status === 'match' && !distribution.length && !assets.length;
  return {ok,status:ok ? 'match' as const : 'drift' as const,recordSha256,configuration,runtime,distribution,assets};
}
