import { constants, type BigIntStats } from 'node:fs';
import { copyFile, link, lstat, open, realpath, unlink } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { Fault, sha, writePrivate } from '../core/util.js';
import { orphanKeyPrivacy, restrictToOwner } from '../core/win-acl.js';

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const alreadyInitialized = () =>
  Object.assign(new Error('config.json already exists; left unchanged.'), { code: 'EEXIST' });
const unsafeKey = (reason?: string) =>
  new Fault(
    'profile_key_conflict',
    'Cannot safely resume initialization from admin.token. The original was not replaced. Use a new private profile or inspect the existing one.' +
      (reason ? ` (Windows ACL: ${reason}.)` : ''),
    409,
  );
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const info = (file: string) => lstat(file, { bigint: true });
const keyTemp = (dir: string, bytes: Buffer) => path.join(dir, `.oaa-init-key-${sha(bytes)}.tmp`);

async function missing(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    if (code(error) === 'ENOENT') return true;
    throw error;
  }
}

export async function requireNewConfig(file: string): Promise<void> {
  if (!(await missing(file))) throw alreadyInitialized();
}

async function removeTemp(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if (code(error) !== 'ENOENT') throw error;
  }
}

async function protectNewFile(file: string, verify: boolean) {
  if (process.platform === 'win32') await restrictToOwner(file);
  if (!verify) return;
  const issue = await privateProfileFileIssue(file);
  if (issue)
    throw new Fault(
      'caller_key_recovery_required',
      'The new caller key could not be stored privately.' +
        (process.platform === 'win32' ? ` (Windows ACL: ${issue}.)` : ''),
      409,
    );
}

/** Stage complete bytes and publish without replacing an operator's or another initializer's file. */
async function publishNew(
  temp: string,
  target: string,
  bytes: Buffer,
  privateDestination = false,
): Promise<boolean> {
  const out = await open(temp, 'wx', 0o600);
  try {
    try {
      await protectNewFile(temp, privateDestination);
      await out.writeFile(bytes);
      await out.sync();
    } finally {
      await out.close();
    }
    try {
      try {
        await link(temp, target);
      } catch (error) {
        // Keep create-only behavior on volumes without hard links. A damaged copy is never adopted.
        if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes(code(error) ?? '')) throw error;
        if (privateDestination) {
          await writePrivate(path.dirname(target), path.basename(target), bytes, true, () =>
            protectNewFile(target, true),
          );
        } else {
          await copyFile(temp, target, constants.COPYFILE_EXCL);
          if (process.platform === 'win32') await restrictToOwner(target);
        }
      }
      return true;
    } catch (error) {
      if (code(error) === 'EEXIST') return false;
      throw error;
    }
  } finally {
    await removeTemp(temp);
  }
}

/** Publish a prepared private file without replacing a competing writer's destination. */
export function publishPrivateIfAbsent(target: string, bytes: Buffer): Promise<boolean> {
  const temp = path.join(path.dirname(target), `.oaa-new-${randomUUID()}.tmp`);
  return publishNew(temp, target, bytes, true);
}

async function darwinOrphanAclIsPrivate(dir: string, name: string): Promise<boolean> {
  // An extended allow entry can grant access even on a mode-0600 file on macOS.
  try {
    const { stdout } = await promisify(execFile)('/bin/ls', ['-lde', '.', './' + name], {
      cwd: dir,
      env: { LC_ALL: 'C', LANG: 'C' },
      timeout: 3000,
      maxBuffer: 65536,
    });
    return stdout
      .split('\n')
      .filter((line) => /^\s*\d+:/.test(line))
      .every((line) => /\bdeny\b/.test(line) && !/\ballow\b/.test(line));
  } catch {
    return false;
  }
}

/** Check a credential and its containing directory before adopting or replacing its bytes. */
export async function privateProfileFileIssue(file: string): Promise<string | undefined> {
  const dir = path.dirname(file),
    uid = process.getuid?.();
  const parent = await info(dir);
  const s = await info(file);
  if (
    !parent.isDirectory() ||
    !s.isFile() ||
    (uid !== undefined &&
      (parent.uid !== BigInt(uid) ||
        (parent.mode & 0o022n) !== 0n ||
        s.uid !== BigInt(uid) ||
        (s.mode & 0o077n) !== 0n))
  )
    return 'permissions';
  if (process.platform === 'win32') {
    const privacy = await orphanKeyPrivacy(file, dir);
    if (privacy !== 'private') return privacy;
  }
  if (process.platform === 'darwin' && !(await darwinOrphanAclIsPrivate(dir, path.basename(file))))
    return 'permissions';
  return undefined;
}

async function verifyOrphan(dir: string, file: string): Promise<void> {
  const uid = process.getuid?.();
  const before = await info(file);
  const privateFile = (s: BigIntStats) =>
    s.isFile() &&
    s.size === 43n &&
    (uid === undefined || (s.uid === BigInt(uid) && (s.mode & 0o077n) === 0n));
  if (!privateFile(before)) throw unsafeKey();
  const privacy = await privateProfileFileIssue(file);
  if (privacy) throw unsafeKey(process.platform === 'win32' ? privacy : undefined);
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await handle.stat({ bigint: true });
    if (!same(before, opened) || !privateFile(opened) || opened.nlink > 2n) throw unsafeKey();
    const bytes = Buffer.alloc(44);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const key = bytes.subarray(0, bytesRead);
    const encoded = key.toString('latin1');
    if (bytesRead !== 43 || Buffer.from(encoded, 'base64url').toString('base64url') !== encoded)
      throw unsafeKey();
    if (opened.nlink === 2n) {
      // A process may die between linking its completed key and dropping this exact staging name.
      const temp = keyTemp(dir, key);
      try {
        if (!same(opened, await info(temp))) throw unsafeKey();
        await removeTemp(temp);
      } catch (error) {
        if (code(error) !== 'ENOENT') throw error;
      }
    }
    const final = await info(file);
    if (
      !same(opened, final) ||
      opened.mtimeNs !== final.mtimeNs ||
      !privateFile(final) ||
      final.nlink !== 1n
    )
      throw unsafeKey();
  } finally {
    await handle.close();
  }
}

export async function publishInitialFiles(root: string, config: string): Promise<void> {
  const dir = await realpath(root);
  const file = path.join(dir, 'config.json'),
    key = path.join(dir, 'admin.token');
  await requireNewConfig(file);
  let created = false;
  if (await missing(key)) {
    const bytes = Buffer.from(randomBytes(32).toString('base64url'));
    created = await publishNew(keyTemp(dir, bytes), key, bytes);
  }
  if (!created) await verifyOrphan(dir, key);
  if (
    !(await publishNew(
      path.join(dir, `.oaa-init-config-${randomUUID()}.tmp`),
      file,
      Buffer.from(config),
    ))
  )
    throw alreadyInitialized();
}
