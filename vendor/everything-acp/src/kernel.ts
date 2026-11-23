import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { parseManifest } from './manifest.js';
import { GRAMMAR_VERSION, canonicalJson } from './syntax.js';
import { AdapterError } from './types.js';
import { fingerprintFile, readRegularJson } from './file-integrity.js';

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const buildSchema = z.object({
  formatVersion: z.literal(1), grammarVersion: z.literal(GRAMMAR_VERSION), packageVersion: z.string(),
  kernelFingerprint: hashSchema, artifactFingerprint: hashSchema,
  files: z.array(z.object({ path: z.string(), sha256: hashSchema, executable: z.boolean() }).strict()).max(1000),
}).strict();
export type KernelBuild = z.infer<typeof buildSchema>;

export function compileManifest(value: unknown) {
  const manifest = parseManifest(value);
  return { grammarVersion: GRAMMAR_VERSION, configFingerprint: sha256(canonicalJson(manifest)), manifest };
}

async function inventoryBuild(directory: string, expected?: ReadonlySet<string>, signal?: AbortSignal): Promise<KernelBuild> {
  const files: KernelBuild['files'] = [];
  async function visit(relative = ''): Promise<void> {
    signal?.throwIfAborted();
    for (const name of (await readdir(join(directory, relative))).sort()) {
      signal?.throwIfAborted();
      const path = relative ? `${relative}/${name}` : name;
      if (path === 'kernel-build.json' || path === 'native/.cache') continue;
      const info = await lstat(join(directory, path));
      if (info.isDirectory()) await visit(path);
      else if (info.isFile()) {
        if (files.length >= 1000 || (expected && !expected.has(path))) throw new Error('Unexpected runtime file.');
        files.push({ path, ...await fingerprintFile(join(directory,path),signal) });
      }
      else throw new AdapterError('kernel_integrity', 'Published runtime must not contain symbolic links or special files.');
    }
  }
  await visit();
  const pkg = z.object({version:z.string()}).parse(await readRegularJson(join(directory,'runtime-package.json'),1_000_000,signal));
  const code = files.filter(file => !file.path.endsWith('.md') && !file.path.endsWith('.d.ts'));
  return { formatVersion: 1, grammarVersion: GRAMMAR_VERSION, packageVersion: pkg.version,
    kernelFingerprint: sha256(canonicalJson(code)), artifactFingerprint: sha256(canonicalJson(files)), files };
}

export function describeBuild(directory: string): Promise<KernelBuild> { return inventoryBuild(directory); }

export async function inspectKernel(directory = dirname(fileURLToPath(import.meta.url)), signal?: AbortSignal): Promise<KernelBuild> {
  try {
    const recorded = buildSchema.parse(await readRegularJson(join(directory,'kernel-build.json'),4_000_000,signal));
    const actual = await inventoryBuild(directory,new Set(recorded.files.map(file => file.path)),signal);
    signal?.throwIfAborted();
    if (canonicalJson(recorded) !== canonicalJson(actual)) throw new Error('Fingerprint mismatch.');
    return actual;
  } catch {
    signal?.throwIfAborted();
    throw new AdapterError('kernel_integrity', 'Runtime build is missing, incomplete or modified. Rebuild before generating or certifying wrappers.');
  }
}
