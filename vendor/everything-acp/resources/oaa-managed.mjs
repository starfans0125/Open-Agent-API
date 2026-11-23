import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { decodeJson, readRegularBytes } from './file-integrity.js';
import { compileManifest } from './kernel.js';
import { manifestAt } from './manifest.js';
import { checkWrapper } from './wrapper-check.js';

const hash = /^[a-f0-9]{64}$/;
const maxRecipeBytes = 1024 * 1024;

// Keep v0.0.71's single-link, byte-pinned recipe contract. Resolve relative assets
// from these same bytes rather than reopening the manifest after verifying it.
async function recipeBytes(file) {
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > maxRecipeBytes)
      throw Error('Invalid managed recipe.');
    const bytes = Buffer.allocUnsafe(before.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        Math.min(65536, bytes.length - offset),
        offset,
      );
      if (!bytesRead) throw Error('Incomplete managed recipe.');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== before.size || after.ctimeMs !== before.ctimeMs || after.nlink !== 1)
      throw Error('Managed recipe changed during inspection.');
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function inspectManagedRecipe(file, recipeSha256, recordSha256, scope = 'package') {
  if (
    !isAbsolute(file) ||
    !['descriptor', 'package'].includes(scope) ||
    (recipeSha256 !== undefined && !hash.test(recipeSha256)) ||
    (recordSha256 !== undefined && (!hash.test(recordSha256) || basename(file) !== 'adapter.json'))
  )
    throw Error('Invalid managed descriptor.');
  const bytes = await recipeBytes(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (recipeSha256 !== undefined && recipeSha256 !== digest) throw Error('Managed recipe changed.');
  const document = decodeJson(bytes);
  const manifest = manifestAt(document, file);
  if (manifest.status !== 'ready') throw Error('Managed recipe is not ready.');
  const directory = dirname(file);
  if (recordSha256 !== undefined) {
    const signal = AbortSignal.timeout(30000);
    if (scope === 'descriptor') {
      const record = await readRegularBytes(
        join(directory, 'wrapper-build.json'),
        4_000_000,
        signal,
      );
      if (createHash('sha256').update(record).digest('hex') !== recordSha256)
        throw Error('Wrapper record changed.');
    } else {
      const check = await checkWrapper(directory, { recordSha256, signal });
      if (!check.ok || check.configuration?.actual !== compileManifest(document).configFingerprint)
        throw Error('Generated wrapper no longer matches its recorded files.');
    }
  } else {
    const recorded = await lstat(join(directory, 'wrapper-build.json')).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (recorded) throw Error('A recorded wrapper requires its original record digest.');
  }
  return { manifest, digest };
}
