import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { LIMITS } from '../core/limits.js';
import { Fault, relativeName, safePath } from '../core/util.js';

export const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

const changed = () => new Fault('file_integrity', 'A prepared workspace file has changed.');

function stamp(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function fileStamp(stat: BigIntStats): string {
  if (!stat.isFile()) throw new Fault('invalid_file', 'Expected a regular workspace file.');
  return stamp(stat);
}

const invalidPath = () =>
  new Fault('invalid_path', 'Symlinks and non-directory parents are not allowed.');

async function directoryStamp(directory: string): Promise<string> {
  const current = await lstat(directory, { bigint: true });
  if (!current.isDirectory()) throw invalidPath();
  return stamp(current);
}

/** Share path observations only within one activation. A changed tree falls back to fresh checks. */
export async function matchesWorkspaceFiles(
  root: string,
  expected: ReadonlyMap<string, string>,
): Promise<boolean> {
  // The second directory check is not worthwhile for small manifests.
  if (expected.size < 4) return false;
  try {
    const base = await realpath(root);
    const originalRoot = await directoryStamp(base);
    const parents = new Map<string, string>();
    for (const [name, previous] of expected) {
      const parts = relativeName(name).split('/');
      const leaf = parts.pop()!;
      let dirname = base;
      for (const part of parts) {
        dirname = path.join(dirname, part);
        if (!parents.has(dirname)) {
          if (parents.size >= 4096) return false;
          parents.set(dirname, await directoryStamp(dirname));
        }
      }
      const observed = await lstat(path.join(dirname, leaf), { bigint: true });
      if (observed.isSymbolicLink()) throw invalidPath();
      if (fileStamp(observed) !== previous) return false;
    }
    for (const [directory, before] of parents)
      if ((await directoryStamp(directory)) !== before) return false;
    return (await realpath(root)) === base && (await directoryStamp(base)) === originalRoot;
  } catch (error) {
    if (missing(error) || (error as NodeJS.ErrnoException)?.code === 'ENOTDIR') return false;
    throw error;
  }
}

export async function workspaceFileStamp(root: string, name: string): Promise<string | undefined> {
  try {
    const target = await safePath(root, name);
    return fileStamp(await lstat(target, { bigint: true }));
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

/** Bind a verified digest to one opened file, not to a later lookup of its name. */
export async function verifiedWorkspaceFileStamp(
  root: string,
  name: string,
  digest: string,
): Promise<string> {
  const target = await safePath(root, name);
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat({ bigint: true });
    const stamp = fileStamp(before);
    if (before.size > BigInt(LIMITS.workspaceTransferBytes)) throw changed();
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      if (offset > LIMITS.workspaceTransferBytes) throw changed();
      hash.update(chunk.subarray(0, bytesRead));
    }
    if (
      hash.digest('hex') !== digest ||
      stamp !== fileStamp(await handle.stat({ bigint: true })) ||
      stamp !== (await workspaceFileStamp(root, name))
    )
      throw changed();
    return stamp;
  } finally {
    await handle.close();
  }
}
