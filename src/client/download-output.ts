import { constants, type BigIntStats } from 'node:fs';
import { link, lstat, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { bi } from '../core/locale.js';
import { Fault } from '../core/util.js';
import { restrictToOwner } from '../core/win-acl.js';
import { windowsUnsafeSegment } from '../core/win-path.js';
import { moveNewOutput } from './move-new-output.js';

const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? '';
const noLinks = new Set([
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EPERM',
  'EACCES',
  'EXDEV',
  'EMLINK',
  'EINVAL',
]);
const noExclusiveMove = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL']);
const exists = () =>
  new Fault(
    'output_exists',
    bi('输出路径已存在，未覆盖。', 'Output already exists; it was not replaced.'),
  );
async function named(file: string) {
  try {
    return await lstat(file, { bigint: true });
  } catch (e) {
    if (code(e) !== 'ENOENT') throw e;
    return undefined;
  }
}
async function confirmsFile(
  name: string,
  prepared: BigIntStats,
  current: BigIntStats | undefined,
  data: Buffer,
  allowMissingIdentity = false,
) {
  // Timestamps can settle on close. A destination receipt needs both file identity and
  // bytes; only the separately named recovery copy may be verified without an inode.
  const matches = (s: BigIntStats | undefined) =>
    s?.isFile() &&
    s.dev === prepared.dev &&
    s.size === prepared.size &&
    (s.ino !== 0n && prepared.ino !== 0n ? s.ino === prepared.ino : allowMissingIdentity);
  if (!matches(current)) return false;
  const file = await open(
    name,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const part = Buffer.allocUnsafe(Math.min(data.length, 65536));
    if (!matches(await file.stat({ bigint: true }))) return false;
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await file.read(
        part,
        0,
        Math.min(part.length, data.length - offset),
        offset,
      );
      if (
        !bytesRead ||
        !part.subarray(0, bytesRead).equals(data.subarray(offset, offset + bytesRead))
      )
        return false;
      offset += bytesRead;
    }
    return !!matches(await named(name));
  } finally {
    await file.close();
  }
}

/** Publish only a completely written, flushed and closed download, never over an existing name. */
export async function saveDownloadedFile(file: string, data: Buffer): Promise<void> {
  const dir = await realpath(path.dirname(file)),
    leaf = path.basename(file);
  if (process.platform === 'win32' && windowsUnsafeSegment(leaf))
    throw new Fault('invalid_path', 'Choose a regular file name.');
  const target = path.join(dir, leaf);
  if (await named(target)) throw exists(); // Fast refusal; the commit itself must still be exclusive.
  const scratch = await mkdtemp(path.join(dir, '.oaa-download-')),
    stage = path.join(scratch, 'part');
  let created = false,
    keep = false;
  try {
    if (process.platform === 'win32') await restrictToOwner(scratch);
    const out = await open(stage, 'wx', 0o600);
    created = true;
    let prepared: BigIntStats;
    try {
      if (process.platform === 'win32') await restrictToOwner(stage);
      await out.writeFile(data);
      await out.sync();
      prepared = await out.stat({ bigint: true });
      if (!prepared.isFile() || prepared.size !== BigInt(data.length))
        throw new Error('Incomplete staged download.');
    } finally {
      await out.close();
    }
    try {
      await link(stage, target);
    } catch (e) {
      if (code(e) === 'EEXIST') throw exists();
      // For a lost acknowledgement, identical contents alone do not identify our file.
      if (await confirmsFile(target, prepared, await named(target), data)) return;
      if (!noLinks.has(code(e))) throw e;
      try {
        await moveNewOutput(stage, target);
        created = false;
      } catch (moveError) {
        if (code(moveError) === 'EEXIST') throw exists();
        const remaining = await named(stage);
        if (!remaining) {
          created = false;
          if (await confirmsFile(target, prepared, await named(target), data)) return;
        } else if (
          !remaining.isFile() ||
          (prepared.ino !== 0n &&
            remaining.ino !== 0n &&
            (remaining.dev !== prepared.dev || remaining.ino !== prepared.ino))
        ) {
          created = false; // The old staging name now belongs to someone else.
        }
        if (
          noExclusiveMove.has(code(moveError)) &&
          (await confirmsFile(stage, prepared, remaining, data, true))
        ) {
          // Some minimal systems/volumes expose neither primitive. Keep the complete bytes
          // for the operator rather than publishing a partial copy or requiring another fetch.
          keep = true;
          const saved = JSON.stringify(stage);
          throw new Fault(
            'download_publish_unavailable',
            bi(
              '不能以不覆盖方式提交到这个位置。完整下载保存在 ' + saved,
              'Cannot publish without replacing another file here. Complete download retained at ' +
                saved,
            ),
            409,
          );
        }
        throw moveError;
      }
    }
  } finally {
    if (!keep) {
      try {
        if (created)
          await unlink(stage).catch((e) => {
            if (code(e) !== 'ENOENT') throw e;
          });
        await rmdir(scratch);
      } catch {
        process.emitWarning('Could not remove download staging files.', {
          code: 'OAA_DOWNLOAD_CLEANUP',
        });
      }
    }
  }
}
