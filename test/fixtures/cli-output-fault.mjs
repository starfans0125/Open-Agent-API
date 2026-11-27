import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';

// Loaded only by a test CLI child. All files and the injected operation belong to its fixture.
const root = process.env.OAA_TEST_OUTPUT_DIR ?? process.env.OAA_TEST_DOWNLOAD_DIR;
const target = process.env.OAA_TEST_OUTPUT_OUT ?? process.env.OAA_TEST_DOWNLOAD_OUT;
const fault = process.env.OAA_TEST_OUTPUT_FAULT ?? process.env.OAA_TEST_DOWNLOAD_FAULT;
if (!root || !path.isAbsolute(root) || !target?.startsWith(root + path.sep))
  throw new Error('Expected a destination inside the output fixture.');
const isStage = (name) => {
  if (typeof name !== 'string') return false;
  const parent = path.dirname(name);
  return (
    path.dirname(parent) === path.dirname(target) &&
    /^\.oaa-(?:download|export)-/.test(path.basename(parent)) &&
    path.basename(name) === 'part'
  );
};
const failure = (code) => Object.assign(new Error('fixture: ' + code), { code });
const originalLink = fs.link.bind(fs);
fs.link = async (from, to) => {
  if (to !== target) return originalLink(from, to);
  if (fault === 'late-writer') await fs.writeFile(target, 'other writer', { flag: 'wx' });
  if (['no-links', 'late-writer', 'no-primitives', 'no-inode', 'lost-move-ack'].includes(fault))
    throw failure('ENOTSUP');
  if (fault === 'lost-ack' || fault === 'settled-time' || fault === 'changed-data') {
    await originalLink(from, to);
    if (fault === 'settled-time')
      await fs.utimes(to, new Date(1000000000000), new Date(1000000000000));
    if (fault === 'changed-data')
      await fs.writeFile(to, Buffer.alloc((await fs.stat(to)).size, 65));
    throw failure('EIO');
  }
  if (fault === 'independent-copy') {
    await fs.writeFile(to, await fs.readFile(from), { flag: 'wx' });
    throw failure('EIO');
  }
  return originalLink(from, to);
};
if (fault === 'no-inode') {
  const originalStat = fs.lstat.bind(fs);
  fs.lstat = async (file, ...args) => {
    const st = await originalStat(file, ...args);
    if (isStage(file) && args[0]?.bigint) st.ino = 0n;
    return st;
  };
}
if (fault === 'no-primitives' || fault === 'no-inode' || fault === 'lost-move-ack') {
  const original = childProcess.execFile,
    asPromise = promisify(original);
  const isMove = (bin, args, opts) =>
    opts?.env?.OAA_DOWNLOAD_TARGET === target ||
    (['/usr/bin/osascript', '/usr/bin/python3'].includes(bin) && args.at(-1) === target);
  const missing = path.join(root, 'no-system-helper-in-fixture');
  function wrapped(bin, args, opts, callback) {
    if (!isMove(bin, args, opts)) return original(bin, args, opts, callback);
    if (fault !== 'lost-move-ack') return original(missing, args, opts, callback);
    return original(bin, args, opts, (error, stdout, stderr) =>
      callback(error ?? failure('EIO'), stdout, stderr),
    );
  }
  wrapped[promisify.custom] = async (bin, args, opts) => {
    if (!isMove(bin, args, opts)) return asPromise(bin, args, opts);
    await asPromise(fault !== 'lost-move-ack' ? missing : bin, args, opts);
    throw failure('EIO');
  };
  childProcess.execFile = wrapped;
}
if (['write', 'short', 'pause', 'sync', 'close'].includes(fault)) {
  const open = fs.open.bind(fs);
  fs.open = async (name, ...args) => {
    const h = await open(name, ...args);
    const flags = args[0];
    if (
      (name !== target && !isStage(name)) ||
      !(
        flags === 'wx' ||
        (typeof flags === 'number' && flags & (constants.O_WRONLY | constants.O_RDWR))
      )
    )
      return h;
    const write = h.writeFile.bind(h),
      close = h.close.bind(h);
    h.writeFile = async (data, ...options) => {
      if (fault === 'sync' || fault === 'close') return write(data, ...options);
      const bytes = typeof data === 'string' ? Buffer.from(data) : data;
      await h.write(bytes.subarray(0, 1));
      if (fault === 'write') throw failure('ENOSPC');
      if (fault === 'short') return;
      process.send({ point: 'written-prefix' });
      await new Promise(() => setInterval(() => {}, 60_000));
    };
    if (fault === 'sync')
      h.sync = async () => {
        throw failure('ENOSPC');
      };
    if (fault === 'close')
      h.close = async () => {
        await close();
        throw failure('EIO');
      };
    return h;
  };
}
syncBuiltinESMExports();
