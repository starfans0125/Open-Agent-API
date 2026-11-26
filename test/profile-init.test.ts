import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initialize, loadConfig } from '../src/config/config.js';
import {
  classifyWindowsProfileAcl,
  orphanKeyPrivacy,
  restrictToOwner,
  runWindowsProfileScript,
} from '../src/core/win-acl.js';

test(
  'native profile probes do not load modules advertised by the invoking shell',
  { skip: process.platform !== 'win32' },
  async () => {
    const answer = await runWindowsProfileScript(
      "if ($env:PSModulePath.Contains('oaa-untrusted-module-path')) {exit 2}; [Console]::Out.Write('system-module-path')",
      { PSModulePath: 'C:\\oaa-untrusted-module-path' },
    );
    assert.equal(answer, 'system-module-path');
  },
);

test('Windows owner-key decisions distinguish readable directories from writable directories or shared keys', () => {
  const self = 'S-1-5-21-123-1001',
    everyone = 'S-1-1-0';
  const own = { who: self, kind: 0, flags: 0, rights: 0x1f01ff };
  const shared = (rights: number, flags = 0) => ({ who: everyone, kind: 0, flags, rights });
  const check = (dir = own, key = own) =>
    classifyWindowsProfileAcl({
      user: self,
      items: [
        { owner: 'S-1-5-32-544', rules: [own, dir] },
        { owner: self, rules: [own, key] },
      ],
    });
  assert.equal(check(shared(0x20089)), 'private');
  assert.equal(check(shared(0x40000000)), 'shared-directory');
  assert.equal(check(own, shared(1)), 'shared-key');
  assert.equal(check(shared(0x10000000, 2)), 'private');
  assert.equal(classifyWindowsProfileAcl({ user: self, items: [] }), 'unreadable');
});

test('Windows caller-key privacy retries a missing observation once, never a reported unsafe ACL', async () => {
  const verify = async (observations: string[], expected: string) => {
    const queue = [...observations];
    const result = await orphanKeyPrivacy('file', 'parent', async (file, dir) => {
      assert.equal(file, 'file');
      assert.equal(dir, 'parent');
      assert.ok(queue.length, 'unexpected additional observation');
      return queue.shift()!;
    });
    assert.equal(result, expected);
    assert.equal(queue.length, 0);
  };
  await verify(['acl-query-unavailable', 'private'], 'private');
  await verify(['acl-query-exit-1', 'shared-key'], 'shared-key');
  await verify(['acl-query-unavailable', 'acl-query-unavailable'], 'acl-query-unavailable');
  for (const decision of ['private', 'shared-key', 'shared-directory', 'unreadable', 'key-owner'])
    await verify([decision], decision);
});

async function profile(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oaa-init-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (process.platform === 'win32') assert.ok(await restrictToOwner(root));
  return { root, config: path.join(root, 'config.json'), key: path.join(root, 'admin.token') };
}

test('init resumes an interrupted profile without replacing its original owner key', async (t) => {
  const { root, config, key } = await profile(t);
  const token = randomBytes(32).toString('base64url');
  await writeFile(key, token, { mode: 0o600 });
  if (process.platform === 'win32') assert.ok(await restrictToOwner(key));
  const original = await lstat(key);
  assert.equal(await initialize(root), config);
  assert.equal((await loadConfig(config)).keys[0]?.tokenFile, key);
  assert.ok((await readFile(key, 'utf8')) === token);
  assert.equal((await lstat(key)).ino, original.ino);
  const bytes = await readFile(config);
  await assert.rejects(initialize(root), { code: 'EEXIST' });
  assert.deepEqual(await readFile(config), bytes);
  assert.deepEqual((await readdir(root)).sort(), ['admin.token', 'config.json']);
});

test('an existing configuration, even an incomplete one, never causes init to mint a new key', async (t) => {
  const { root, config, key } = await profile(t);
  const bytes = '{"operator-owned":';
  await writeFile(config, bytes);
  await assert.rejects(initialize(root));
  await assert.rejects(lstat(key), { code: 'ENOENT' });
  assert.equal(await readFile(config, 'utf8'), bytes);
});

test('init preserves unexpected or non-private remnants rather than adopting them', async (t) => {
  for (const kind of [
    'short',
    'noncanonical',
    'directory',
    'external-link',
    ...(process.platform === 'win32' ? [] : ['world-readable', 'shared-dir', 'symlink']),
  ]) {
    await t.test(kind, async (t) => {
      const { root, config, key } = await profile(t);
      const original = randomBytes(32).toString('base64url');
      if (kind === 'directory') await mkdir(key);
      else if (kind === 'symlink' || kind === 'external-link') {
        const outside = (await profile(t)).key;
        await writeFile(outside, original, { mode: 0o600 });
        if (kind === 'symlink') await symlink(outside, key);
        else await link(outside, key);
      } else {
        await writeFile(
          key,
          kind === 'short' ? 'partial' : kind === 'noncanonical' ? 'A'.repeat(42) + 'B' : original,
          { mode: 0o600 },
        );
        if (kind === 'world-readable') await chmod(key, 0o644);
        if (kind === 'shared-dir') await chmod(root, 0o777);
      }
      const before = await lstat(key);
      const bytes = before.isDirectory() ? null : await readFile(key);
      await assert.rejects(initialize(root));
      await assert.rejects(lstat(config), { code: 'ENOENT' });
      assert.equal((await lstat(key)).ino, before.ino);
      if (bytes) assert.ok((await readFile(key)).equals(bytes));
    });
  }
});

test(
  'macOS extended grants do not turn a shared orphan into an owner key',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    for (const target of ['key', 'directory']) {
      const p = await profile(t);
      await writeFile(p.key, randomBytes(32).toString('base64url'), { mode: 0o600 });
      execFileSync('/bin/chmod', [
        '+a',
        target === 'key' ? 'everyone allow read' : 'everyone allow add_file',
        target === 'key' ? p.key : p.root,
      ]);
      assert.equal((await lstat(p.key)).mode & 0o077, 0);
      await assert.rejects(initialize(p.root), { code: 'profile_key_conflict' });
      await assert.rejects(lstat(p.config), { code: 'ENOENT' });
    }
  },
);

test(
  'Windows recovery refuses an owner key that grants read access to everyone',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const p = await profile(t);
    await writeFile(p.key, randomBytes(32).toString('base64url'), { mode: 0o600 });
    assert.ok(await restrictToOwner(p.key));
    execFileSync('icacls', [p.key, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' });
    await assert.rejects(initialize(p.root), { code: 'profile_key_conflict' });
    await assert.rejects(lstat(p.config), { code: 'ENOENT' });
  },
);

test('simultaneous initializers publish only one complete configuration and owner key', async (t) => {
  const { root, config, key } = await profile(t);
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => initialize(root)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'EEXIST');
  assert.equal((await loadConfig(config)).keys[0]?.tokenFile, key);
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(await readFile(key, 'utf8')));
  assert.deepEqual((await readdir(root)).sort(), ['admin.token', 'config.json']);
});

function initChild(root: string, env: NodeJS.ProcessEnv) {
  return fork(path.resolve('dist/src/cli.js'), ['init', '--dir', root], {
    execArgv: [
      '--import',
      pathToFileURL(path.resolve('test/fixtures/profile-init-interrupt.mjs')).href,
    ],
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
}

test('a killed CLI never exposes half a key or half a configuration on the link path', async (t) => {
  for (const cut of [
    'before:admin.token',
    'after:admin.token',
    'before:config.json',
    'after:config.json',
  ]) {
    await t.test(cut, async (t) => {
      const p = await profile(t);
      const child = initChild(p.root, { OAA_TEST_INIT_CUT: cut });
      const closed = once(child, 'exit');
      try {
        const [notice] = await Promise.race([
          once(child, 'message', { signal: AbortSignal.timeout(15_000) }),
          closed.then(() => {
            throw new Error('Initializer exited before the requested publication boundary');
          }),
        ]);
        assert.equal(notice.point, cut);
      } finally {
        child.kill('SIGKILL');
        await closed;
      }
      const original = cut === 'before:admin.token' ? null : await readFile(p.key);
      if (cut === 'after:config.json') {
        assert.equal((await loadConfig(p.config)).keys[0]?.tokenFile, p.key);
        await assert.rejects(initialize(p.root), { code: 'EEXIST' });
      } else {
        await assert.rejects(lstat(p.config), { code: 'ENOENT' });
        assert.equal(await initialize(p.root), p.config);
      }
      assert.equal((await loadConfig(p.config)).keys[0]?.tokenFile, p.key);
      const key = await readFile(p.key);
      assert.equal(key.byteLength, 43);
      if (original) assert.ok(key.equals(original));
      assert.equal((await lstat(p.key)).nlink, 1);
    });
  }
});

test('create-only initialization still works when the volume cannot hard-link', async (t) => {
  const p = await profile(t);
  const run = () => once(initChild(p.root, { OAA_TEST_INIT_NO_LINKS: '1' }), 'exit');
  assert.equal((await run())[0], 0);
  const original = await readFile(p.key);
  assert.equal((await run())[0], 1);
  assert.ok((await readFile(p.key)).equals(original));
  assert.equal((await loadConfig(p.config)).keys[0]?.tokenFile, p.key);
});
