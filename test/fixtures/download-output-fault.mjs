import fs from 'node:fs/promises';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';

// Loaded only by a test CLI child. All files and the injected operation belong to its fixture.
const root = process.env.OAA_TEST_DOWNLOAD_DIR;
const target = process.env.OAA_TEST_DOWNLOAD_OUT;
const fault = process.env.OAA_TEST_DOWNLOAD_FAULT;
const failure = (code) => Object.assign(new Error('fixture: ' + code), { code });
const sentinel = Buffer.from('fixture download:');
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
    if (path.basename(file) === 'part' && args[0]?.bigint) st.ino = 0n;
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
syncBuiltinESMExports();

if (fault === 'write' || fault === 'pause' || fault === 'sync') {
  const probe = await fs.open(path.join(root, 'prototype-' + process.pid), 'wx', 0o600);
  const proto = Object.getPrototypeOf(probe),
    originalWrite = proto.writeFile,
    originalSync = proto.sync;
  await probe.close();
  await fs.unlink(path.join(root, 'prototype-' + process.pid));
  const writing = new WeakSet();
  proto.writeFile = async function (data, ...args) {
    if (!Buffer.isBuffer(data) || !data.subarray(0, sentinel.length).equals(sentinel))
      return originalWrite.call(this, data, ...args);
    writing.add(this);
    if (fault === 'sync') return originalWrite.call(this, data, ...args);
    await this.write(data.subarray(0, 1));
    if (fault === 'write') throw failure('ENOSPC');
    process.send({ point: 'written-prefix' });
    await new Promise(() => setInterval(() => {}, 60_000));
  };
  proto.sync = async function (...args) {
    if (fault === 'sync' && writing.has(this)) throw failure('ENOSPC');
    return originalSync.apply(this, args);
  };
}
