import { execFile } from 'node:child_process';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Fault, relativeName } from '../core/util.js';
import { protectWindowsStage, runWindowsProfileScript } from '../core/win-acl.js';

const exec = promisify(execFile);
const conflict = (reason: string) =>
  new Fault(
    'profile_config_conflict',
    `Profile update stopped: ${reason}. Reload the configuration before retrying.`,
    409,
  );
const info = (file: string) => lstat(file, { bigint: true });
const identical = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const revisionChange = (a: BigIntStats, b: BigIntStats) =>
  !identical(a, b)
    ? 'file identity'
    : a.size !== b.size
      ? 'file size'
      : a.mtimeNs !== b.mtimeNs
        ? 'modification time'
        : a.ctimeNs !== b.ctimeNs
          ? 'change time'
          : undefined;

const creatingGuards = new Map<string, Promise<void>>();
async function prepareGuard(guard: string) {
  try {
    await (await open(guard, 'wx', 0o600)).close();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

// SQLite supplies a process-death-safe OS lock. This zero-byte file never contains configuration.
export async function withProfileWriter<T>(
  dir: string,
  apply: () => Promise<T>,
  subject: 'profile' | 'caller-key' = 'profile',
): Promise<T> {
  const guard = path.join(
    dir,
    subject === 'profile' ? '.oaa-profile-writer' : '.oaa-caller-key-writer',
  );
  // Finish creating and closing the file before any local SQLite handle takes a POSIX lock on it.
  let ready = creatingGuards.get(guard);
  if (!ready) {
    ready = prepareGuard(guard).finally(() => creatingGuards.delete(guard));
    creatingGuards.set(guard, ready);
  }
  await ready;
  const initial = await info(guard);
  if (
    !initial.isFile() ||
    initial.size !== 0n ||
    initial.nlink !== 1n ||
    (process.getuid && (initial.uid !== BigInt(process.getuid()) || (initial.mode & 0o022n) !== 0n))
  )
    throw conflict('writer guard has unexpected type or permissions');
  const db = new DatabaseSync(guard);
  try {
    db.exec('PRAGMA busy_timeout=0');
    const until = performance.now() + (subject === 'caller-key' ? 60_000 : 5000);
    let pause = 25;
    for (;;) {
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (e) {
        const error = e as NodeJS.ErrnoException & { errcode?: number };
        if (error.code !== 'ERR_SQLITE_ERROR' || ![5, 6].includes((error.errcode ?? 0) & 255))
          throw e;
        if (performance.now() >= until) {
          if (subject === 'caller-key')
            throw new Fault(
              'caller_key_unverified',
              'Another caller-key setup is still active; retry without deleting its files.',
              503,
            );
          throw conflict('another configuration writer is still active');
        }
        await delay(pause);
        if (subject === 'caller-key') pause = Math.min(250, pause * 2);
      }
    }
    if (!identical(initial, await info(guard))) throw conflict('writer guard was replaced');
    return await apply();
  } finally {
    db.close();
  }
}

async function snapshot(file: string, expected: Buffer): Promise<BigIntStats> {
  const named = await info(file);
  if (!named.isFile() || named.size !== BigInt(expected.byteLength))
    throw conflict('source type or size differs from the reviewed file');
  const handle = await open(
    file,
    constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const s = await handle.stat({ bigint: true });
    const opening = revisionChange(named, s);
    if (opening || !s.isFile())
      throw conflict(`source changed while opening (${opening ?? 'type'})`);
    const buf = Buffer.alloc(Math.min(expected.byteLength, 65536));
    for (let offset = 0; offset < expected.length;) {
      const { bytesRead } = await handle.read(
        buf,
        0,
        Math.min(buf.length, expected.length - offset),
        offset,
      );
      if (
        !bytesRead ||
        !buf.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))
      )
        throw conflict('source bytes differ from the reviewed configuration');
      offset += bytesRead;
    }
    const closing = revisionChange(s, await info(file));
    if (closing) throw conflict(`source changed while reading (${closing})`);
    return s;
  } finally {
    await handle.close();
  }
}

async function destination(file: string, allowSymlink: boolean): Promise<string> {
  if (!allowSymlink) {
    relativeName(path.basename(file));
    if ((await lstat(file)).isSymbolicLink())
      throw conflict('this writer cannot follow a configuration symlink');
  }
  return realpath(file);
}

let linuxCopyFlags: Promise<string[]> | undefined;
function copyFlags(): Promise<string[]> {
  if (process.platform !== 'linux') return Promise.resolve(['-pP']);
  // GNU cp can copy only metadata, including ACLs and xattrs. Minimal Linux images may use BusyBox.
  return (linuxCopyFlags ??= exec('/bin/cp', ['--help'], { env: { LC_ALL: 'C' }, timeout: 3000 })
    .then(({ stdout }) =>
      stdout.includes('--attributes-only')
        ? ['--attributes-only', '--preserve=all', '--no-dereference', '--']
        : ['-pP'],
    )
    .catch(() => ['-pP']));
}

async function prepare(source: string, stage: string, next: string, original: BigIntStats) {
  if (process.platform === 'win32') {
    const dir = path.dirname(stage),
      expected = await info(dir);
    const privacy = await protectWindowsStage(dir, dir);
    if (privacy !== 'private')
      throw conflict(`temporary directory permissions were not confirmed (${privacy})`);
    if (!expected.isDirectory() || !identical(expected, await info(dir)))
      throw conflict('temporary directory was replaced');
  } else {
    if (process.platform === 'darwin') await exec('/bin/chmod', ['-N', path.dirname(stage)]);
    // Node copyFile drops ACLs and extended attributes on macOS. Preserve source metadata.
    await exec('/bin/cp', [...(await copyFlags()), source, stage], {
      timeout: 15000,
      maxBuffer: 16384,
    });
    const copy = await info(stage);
    if (
      !copy.isFile() ||
      copy.uid !== original.uid ||
      copy.gid !== original.gid ||
      copy.mode !== original.mode
    )
      throw conflict('temporary copy did not preserve source metadata');
  }
  const out = await open(
    stage,
    process.platform === 'win32' ? 'wx' : constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    if (process.platform === 'win32') {
      const expected = await out.stat({ bigint: true });
      const privacy = await protectWindowsStage(stage, path.dirname(stage));
      if (privacy !== 'private')
        throw conflict(`temporary file permissions were not confirmed (${privacy})`);
      const named = await info(stage);
      if (!named.isFile() || named.nlink !== 1n || !identical(expected, named))
        throw conflict('temporary file was replaced');
    }
    await out.truncate(0);
    await out.writeFile(next, 'utf8');
    await out.sync();
    if (process.platform !== 'win32' && (await out.stat({ bigint: true })).mode !== original.mode)
      throw conflict('temporary file mode changed while staging');
  } finally {
    await out.close();
  }
}

async function replace(stage: string, target: string) {
  if (process.platform !== 'win32') {
    await rename(stage, target);
    return;
  }
  // File.Replace keeps the destination DACL and alternate streams; MoveFileEx does not.
  await runWindowsProfileScript(
    "$ErrorActionPreference='Stop'; [System.IO.File]::Replace($env:OAA_PROFILE_NEW,$env:OAA_PROFILE_TARGET,[System.Management.Automation.Language.NullString]::Value)",
    { OAA_PROFILE_NEW: stage, OAA_PROFILE_TARGET: target },
  );
}

/** Compare the bytes the caller edited, then atomically replace the named file on its own volume. */
export async function replaceProfileConfig(
  file: string,
  expected: string,
  next: string,
  { allowSymlink = false }: { allowSymlink?: boolean } = {},
): Promise<void> {
  const target = await destination(file, allowSymlink);
  const before = Buffer.from(expected);
  const original = await snapshot(target, before);
  if (expected === next) return;
  const dir = path.dirname(target),
    temp = await mkdtemp(path.join(dir, '.oaa-profile-edit-'));
  const stage = path.join(temp, 'config.json');
  try {
    await prepare(target, stage, next, original);
    const proposed = await info(stage);
    await withProfileWriter(dir, async () => {
      if ((await destination(file, allowSymlink)) !== target)
        throw conflict('configuration path now resolves elsewhere');
      const change = revisionChange(original, await snapshot(target, before));
      if (change) throw conflict(`source changed before replacement (${change})`);
      try {
        await replace(stage, target);
      } catch (error) {
        // A native replacement may have completed before its caller received the acknowledgement.
        const moved = await lstat(stage).then(
          () => false,
          (e: NodeJS.ErrnoException) => e.code === 'ENOENT',
        );
        if (
          !moved ||
          !(await snapshot(target, Buffer.from(next)).then(
            (s) => identical(s, proposed),
            () => false,
          ))
        )
          throw error;
      }
    });
  } finally {
    try {
      await unlink(stage).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      await rmdir(temp);
    } catch {
      process.emitWarning('A private profile staging directory could not be removed.', {
        code: 'OAA_PROFILE_CLEANUP',
      });
    }
  }
}
