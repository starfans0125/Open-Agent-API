import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

const missing = (name: string) => assert.rejects(lstat(name), { code: 'ENOENT' });
const content = (id: string) => Buffer.from('fixture download: ' + id + '\0\n');

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'oaa-download-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, "operator's new file - caf\u00e9");
  const token = path.join(dir, 'fixture.token');
  await writeFile(token, 'local-only-fixture', { mode: 0o600 });
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer local-only-fixture') return res.writeHead(403).end();
    const url = new URL(req.url!, 'http://fixture');
    const id =
      /^\/v1\/files\/([^/]+)\/content$/.exec(url.pathname)?.[1] ??
      (url.pathname === '/v1/catalog/agent/content' &&
      url.searchParams.get('agent_version') === 'pinned'
        ? url.searchParams.get('agent')
        : null);
    if (!id) return res.writeHead(404).end();
    const body = content(id);
    return res.writeHead(200, { 'content-length': body.length }).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  function start(kind: 'download' | 'agent', id: string, fault = '', dest = out) {
    const proc = fork(
      path.resolve('dist/src/cli.js'),
      [
        kind,
        id,
        '--out',
        dest,
        '--token-file',
        token,
        '--url',
        url,
        ...(kind === 'agent' ? ['--agent-version', 'pinned'] : []),
      ],
      {
        execArgv: fault
          ? [
              '--import',
              pathToFileURL(path.resolve('test/fixtures/download-output-fault.mjs')).href,
            ]
          : [],
        env: {
          ...process.env,
          OAA_TEST_DOWNLOAD_DIR: dir,
          OAA_TEST_DOWNLOAD_OUT: dest,
          OAA_TEST_DOWNLOAD_FAULT: fault,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    let stdout = '',
      stderr = '';
    proc.stdout!.on('data', (chunk) => {
      stdout += chunk;
    });
    proc.stderr!.on('data', (chunk) => {
      stderr += chunk;
    });
    const ended = once(proc, 'close').then(([code]) => ({ code, stdout, stderr }));
    return { proc, ended };
  }
  return { dir, out, start };
}

for (const kind of ['download', 'agent'] as const) {
  test(
    kind + ' --out leaves the new name free after a partial write or a failed flush',
    async (t) => {
      const f = await fixture(t);
      for (const fault of ['write', 'sync']) {
        const result = await f.start(kind, 'document', fault).ended;
        assert.equal(result.code, 1, result.stderr);
        assert.equal(result.stdout, '');
        await missing(f.out);
        assert.deepEqual(await readdir(f.dir), ['fixture.token']);
      }
      const finished = await f.start(kind, 'document').ended;
      assert.equal(finished.code, 0, finished.stderr);
      assert.deepEqual(await readFile(f.out), content('document'));
      assert.equal(JSON.parse(finished.stdout).bytes, content('document').length);
      if (process.platform !== 'win32') assert.equal((await lstat(f.out)).mode & 0o077, 0);
      const refusal = await f.start(kind, 'other').ended;
      assert.equal(refusal.code, 1);
      assert.equal(refusal.stdout, '');
      assert.deepEqual(await readFile(f.out), content('document'));
    },
  );
}

test('a killed download never exposes a prefix at the requested name or blocks a later CLI', async (t) => {
  const f = await fixture(t);
  const first = f.start('download', 'interrupted', 'pause');
  try {
    const [notice] = await Promise.race([
      once(first.proc, 'message', { signal: AbortSignal.timeout(20_000) }),
      first.ended.then((result) => {
        throw new Error('CLI exited before the partial write: ' + result.stderr);
      }),
    ]);
    assert.deepEqual(notice, { point: 'written-prefix' });
    await missing(f.out);
  } finally {
    first.proc.kill('SIGKILL');
    await first.ended;
  }
  await missing(f.out);
  const retry = await f.start('download', 'retry').ended;
  assert.equal(retry.code, 0, retry.stderr);
  assert.deepEqual(await readFile(f.out), content('retry'));
});

for (const fault of ['', 'no-links']) {
  test(
    'only one competing CLI publishes complete bytes (' + (fault || 'hard links') + ')',
    async (t) => {
      const f = await fixture(t);
      const ids = ['left', 'right'];
      const results = await Promise.all(ids.map((id) => f.start('download', id, fault).ended));
      assert.deepEqual(
        results.map((r) => r.code).sort(),
        [0, 1],
        results.map((r) => r.stderr).join('\n'),
      );
      const i = results.findIndex((r) => r.code === 0);
      assert.deepEqual(await readFile(f.out), content(ids[i]!));
      assert.equal(results[1 - i]!.stdout, '');
      assert.deepEqual(
        (await readdir(f.dir)).sort(),
        [path.basename(f.out), 'fixture.token'].sort(),
      );
    },
  );
}

test('a competing destination created just before the no-link move is not replaced', async (t) => {
  const f = await fixture(t);
  const r = await f.start('agent', 'metadata', 'late-writer').ended;
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.equal(await readFile(f.out, 'utf8'), 'other writer');
});

test('a missing link acknowledgement is not inferred from equal bytes written by somebody else', async (t) => {
  const f = await fixture(t);
  for (const [fault, expected] of [
    ['lost-ack', 0],
    ['lost-move-ack', 0],
    ['settled-time', 0],
    ['independent-copy', 1],
    ['changed-data', 1],
  ] as const) {
    const dest = path.join(f.dir, fault);
    const r = await f.start('download', 'same', fault, dest).ended;
    assert.equal(r.code, expected, r.stderr);
    assert.equal(!!r.stdout, expected === 0);
    const original = content('same');
    assert.deepEqual(
      await readFile(dest),
      fault === 'changed-data' ? Buffer.alloc(original.length, 65) : original,
    );
    assert.equal((await lstat(dest)).nlink, 1);
  }
});

for (const fault of ['no-primitives', 'no-inode'])
  test(
    'without either publication primitive the CLI identifies the complete recoverable file (' +
      fault +
      ')',
    async (t) => {
      const f = await fixture(t);
      const r = await f.start('download', 'retained', fault).ended;
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /download_publish_unavailable:/);
      await missing(f.out);
      const folders = (await readdir(f.dir)).filter((s) => s.startsWith('.oaa-download-'));
      assert.equal(folders.length, 1);
      const saved = path.join(f.dir, folders[0]!, 'part');
      assert.ok(r.stderr.includes(JSON.stringify(saved)), r.stderr);
      assert.deepEqual(await readFile(saved), content('retained'));
    },
  );

test('download keeps its parent-creation policy, metadata still requires an existing directory', async (t) => {
  const f = await fixture(t);
  const parent = path.join(f.dir, 'new parent'),
    dest = path.join(parent, 'nested');
  assert.equal((await f.start('agent', 'metadata', '', dest).ended).code, 1);
  await missing(parent);
  assert.equal((await f.start('download', 'artifact', '', dest).ended).code, 0);
  assert.deepEqual(await readFile(dest), content('artifact'));
  const existing = path.join(f.dir, 'existing directory');
  await mkdir(existing);
  assert.equal((await f.start('download', 'artifact', '', existing).ended).code, 1);
  assert.deepEqual(await readdir(existing), []);
});

test('an existing or dangling link at the requested name is never followed or replaced', async (t) => {
  const f = await fixture(t);
  const elsewhere = path.join(f.dir, 'preserve');
  try {
    await symlink(elsewhere, f.out, 'file');
  } catch (e) {
    if (process.platform !== 'win32' || (e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    t.skip('Windows account cannot create a test symlink');
    return;
  }
  assert.equal((await f.start('agent', 'unused').ended).code, 1);
  assert.ok((await lstat(f.out)).isSymbolicLink());
  await missing(elsewhere);
  await writeFile(elsewhere, 'mine');
  assert.equal((await f.start('download', 'unused').ended).code, 1);
  assert.ok((await lstat(f.out)).isSymbolicLink());
  assert.equal(await readFile(elsewhere, 'utf8'), 'mine');
});
