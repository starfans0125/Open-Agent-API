import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { initialize } from '../src/config/config.js';
import { replaceProfileConfig } from '../src/config/profile-update.js';
import { protectWindowsStage, restrictToOwner } from '../src/core/win-acl.js';

const exec = promisify(execFile);
const original = '{"rev":0}\n',
  changed = '{"rev":1}\n';
const fixture = path.resolve('test/fixtures/profile-write.mjs');
async function profile(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'oaa-profile-edit-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'profile with spaces.json');
  await writeFile(file, original, { mode: 0o600 });
  if (process.platform === 'win32') assert.ok(await restrictToOwner(file));
  return { dir, file };
}

test('a profile edit publishes whole bytes, preserves protection and rejects stale snapshots', async (t) => {
  const { dir, file } = await profile(t);
  if (process.platform !== 'win32') await chmod(file, 0o640);
  if (process.platform === 'darwin') {
    execFileSync('/bin/chmod', ['+a', 'everyone deny execute', file]);
    execFileSync('/usr/bin/xattr', ['-w', 'dev.oaa.test', 'retained', file]);
  }
  const descriptor = () => execFileSync('icacls.exe', [file], { encoding: 'utf8' }).trim();
  const originalAcl = process.platform === 'win32' ? descriptor() : null;
  if (originalAcl !== null) await writeFile(file + ':oaa-profile-test', 'retained');
  const mode = (await lstat(file)).mode;
  await replaceProfileConfig(file, original, changed);
  assert.equal(await readFile(file, 'utf8'), changed);
  assert.equal((await lstat(file)).mode, mode);
  if (process.platform === 'darwin') {
    assert.match(execFileSync('/bin/ls', ['-lde', file], { encoding: 'utf8' }), /deny execute/);
    assert.equal(
      execFileSync('/usr/bin/xattr', ['-p', 'dev.oaa.test', file], { encoding: 'utf8' }).trim(),
      'retained',
    );
  }
  if (originalAcl !== null) {
    assert.ok(descriptor() === originalAcl, 'the destination DACL changed');
    assert.equal(await readFile(file + ':oaa-profile-test', 'utf8'), 'retained');
  }
  await assert.rejects(replaceProfileConfig(file, original, 'stale'), {
    code: 'profile_config_conflict',
  });
  assert.equal(await readFile(file, 'utf8'), changed);
  assert.deepEqual((await readdir(dir)).sort(), ['.oaa-profile-writer', path.basename(file)]);
});

test('private staging distinguishes a lost ACL acknowledgement from an unconfirmed protection', async () => {
  let writes = 0,
    observations = 0;
  const lost = async () => {
    writes++;
    return false;
  };
  assert.equal(
    await protectWindowsStage('new', 'parent', lost, async () => {
      observations++;
      return 'private';
    }),
    'private',
  );
  assert.equal(writes, 1);
  assert.equal(observations, 1);
  writes = 0;
  assert.equal(
    await protectWindowsStage('new', 'parent', lost, async () => 'shared-key'),
    'shared-key',
  );
  assert.equal(writes, 2, 'unconfirmed protection has a bounded retry, never success');
});

test(
  'Windows can publish after the ACL command loses both acknowledgements',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { file } = await profile(t);
    const r = await exec(process.execPath, [fixture, 'acl-ack-lost', file, changed], {
      timeout: 60000,
    });
    assert.equal(r.stdout.trim(), 'published');
    assert.equal(await readFile(file, 'utf8'), changed);
  },
);

test(
  'only explicitly followed symlinks are edited and other hard links are not mutated',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { dir, file } = await profile(t),
      alias = path.join(dir, 'alias.json'),
      old = path.join(dir, 'old.json');
    await symlink(file, alias);
    await link(file, old);
    await assert.rejects(replaceProfileConfig(alias, original, changed), {
      code: 'profile_config_conflict',
    });
    await replaceProfileConfig(alias, original, changed, { allowSymlink: true });
    assert.ok((await lstat(alias)).isSymbolicLink());
    assert.equal(await readFile(alias, 'utf8'), changed);
    assert.equal(await readFile(old, 'utf8'), original);
  },
);

test('competing CLI processes cannot both publish from one revision', async (t) => {
  const { file } = await profile(t),
    values = ['{"rev":1}\n', '{"rev":2}\n', '{"rev":3}\n'];
  const results = await Promise.all(
    values.map((next) =>
      exec(process.execPath, [fixture, 'write', file, next], { timeout: 30000 }),
    ),
  );
  const status = results.map((r) => r.stdout.trim());
  assert.equal(status.filter((x) => x === 'published').length, 1);
  assert.equal(status.filter((x) => x === 'conflict').length, 2);
  assert.equal(await readFile(file, 'utf8'), values[status.indexOf('published')]);
});

test(
  'Windows profile writes do not depend on the agent-discovery PATH',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { dir, file } = await profile(t);
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
    env.PATH = dir;
    const result = await exec(process.execPath, [fixture, 'write', file, changed], {
      env,
      timeout: 30000,
    });
    assert.equal(result.stdout.trim(), 'published');
    assert.equal(await readFile(file, 'utf8'), changed);
  },
);

test(
  'a lost rename acknowledgement is accepted only after publication',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { file } = await profile(t);
    await assert.rejects(exec(process.execPath, [fixture, 'failed-rename', file, changed]));
    assert.equal(await readFile(file, 'utf8'), original);
    const result = await exec(process.execPath, [fixture, 'lost-ack', file, changed]);
    assert.equal(result.stdout.trim(), 'published');
    assert.equal(await readFile(file, 'utf8'), changed);
  },
);

test('a pre-existing unrelated writer-guard path is preserved', async (t) => {
  const { dir, file } = await profile(t),
    guard = path.join(dir, '.oaa-profile-writer');
  await writeFile(guard, 'operator data');
  await assert.rejects(replaceProfileConfig(file, original, changed), {
    code: 'profile_config_conflict',
  });
  assert.equal(await readFile(guard, 'utf8'), 'operator data');
  assert.equal(await readFile(file, 'utf8'), original);
});

test('the next writer can proceed after the lock owner is killed', async (t) => {
  const { file } = await profile(t);
  const child = fork(
    fixture,
    [process.platform === 'win32' ? 'hold' : 'before-rename', file, changed],
    { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  const closed = once(child, 'exit');
  try {
    const [state] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(15000) }),
      closed.then(() => {
        throw Error('Writer exited without holding its lock');
      }),
    ]);
    assert.equal(state, 'held');
    assert.equal(await readFile(file, 'utf8'), original);
    const retry = replaceProfileConfig(file, original, '{"rev":"recovered"}\n');
    child.kill('SIGKILL');
    await closed;
    await retry;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
  assert.equal(JSON.parse(await readFile(file, 'utf8')).rev, 'recovered');
});

test(
  'a real quickstart file-size limit cannot truncate the existing profile',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { dir } = await profile(t);
    const file = await initialize(dir),
      before = await readFile(file);
    assert.ok(before.length > 1024);
    const cli = path.resolve('dist/src/cli.js');
    await assert.rejects(
      exec(
        '/bin/sh',
        [
          '-c',
          'ulimit -f 1 || exit 99\nexec "$@"',
          'oaa-test',
          process.execPath,
          cli,
          'quickstart',
          '--dir',
          dir,
          '--port',
          '41937',
        ],
        { timeout: 12000 },
      ),
    );
    assert.ok((await readFile(file)).equals(before));
    await assert.rejects(lstat(path.join(dir, 'server.pid')), { code: 'ENOENT' });
    assert.equal(JSON.parse(before.toString()).dataDir, dir);
  },
);
