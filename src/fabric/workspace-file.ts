import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { LIMITS } from '../core/limits.js';
import { Fault, safePath } from '../core/util.js';

export const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

const changed = () => new Fault('file_integrity', 'A prepared workspace file has changed.');

function fileStamp(stat: BigIntStats): string {
  if (!stat.isFile()) throw new Fault('invalid_file', 'Expected a regular workspace file.');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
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
