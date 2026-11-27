import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { formatReviewedBundle, readReviewedBundle } from '../src/client/reviewed-bundle.js';
import { buildBundle } from '../src/lang/bundle.js';
import { decompileToOaaLang, formatOaaLang } from '../src/lang/lang.js';
import { startOutputCli } from './cli-output-child.js';
import { agent } from './helpers.js';

const kinds = ['build', 'fmt', 'decompile', 'integration'] as const;
type Kind = (typeof kinds)[number];
const missing = (name: string) => assert.rejects(fs.lstat(name), { code: 'ENOENT' });
async function fixture(t: TestContext) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'oaa-file-exports-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const outputDir = path.join(dir, 'new parent'),
    out = path.join(outputDir, "reviewer's caf\u00e9");
  const def = path.join(dir, 'agent.json'),
    source = path.join(dir, 'source.oaa'),
    token = path.join(dir, 'local.token');
  const definition = agent({ description: 'Caf\u00e9', instructions: 'Local \u7b14\u8bb0.' });
  const language = decompileToOaaLang(definition);
  await fs.writeFile(def, JSON.stringify(definition));
  await fs.writeFile(source, language);
  await fs.writeFile(token, 'fixture-value-not-for-export', { mode: 0o600 });
  const bundle = await buildBundle(def);
  const args: Record<Kind, string[]> = {
    build: ['build', def],
    fmt: ['fmt', source],
    decompile: ['decompile', def],
    integration: ['integration', '--token-file', token],
  };
  const launcher = {
    mcpServers: {
      'open-agent-api': {
        command: process.execPath,
        args: [
          await fs.realpath(path.resolve('dist/src/cli.js')),
          'mcp',
          '--url',
          'http://127.0.0.1:8787',
          '--token-file',
          token,
        ],
      },
    },
  };
  const expected: Record<Kind, string> = {
    build: formatReviewedBundle(bundle),
    fmt: formatOaaLang(language),
    decompile: language,
    integration: JSON.stringify(launcher, null, 2) + '\n',
  };
  function start(kind: Kind, fault = '', dest = out) {
    return startOutputCli([...args[kind], '--out', dest], dir, dest, fault);
  }
  return { dir, out, outputDir, start, args, expected, version: bundle.digest };
}

for (const kind of kinds)
  test(
    kind + ' --out never exposes a partial export and the same path can be retried',
    async (t) => {
      const f = await fixture(t);
      for (const fault of kind === 'build' ? ['write', 'sync', 'close', 'short'] : ['write']) {
        const failure = await f.start(kind, fault).ended;
        assert.equal(failure.code, 1, failure.stderr);
        assert.equal(failure.stdout, '');
        assert.match(
          failure.stderr,
          fault === 'short' ? /Incomplete staged export/ : /fixture: (ENOSPC|EIO)/,
        );
        await missing(f.out);
        assert.deepEqual(await fs.readdir(f.outputDir), []);
      }
      const ok = await f.start(kind).ended;
      assert.equal(ok.code, 0, ok.stderr);
      const result = JSON.parse(ok.stdout);
      assert.equal(result.file, f.out);
      if (kind === 'build') assert.equal(result.version, f.version);
      if (kind === 'integration') assert.equal(result.installed_globally, false);
      assert.ok(
        (await fs.readFile(f.out)).equals(Buffer.from(f.expected[kind])),
        'UTF-8 export changed',
      );
      if (process.platform !== 'win32') assert.equal((await fs.lstat(f.out)).mode & 0o077, 0);
      const again = await f.start(kind).ended;
      assert.equal(again.code, 1);
      assert.equal(again.stdout, '');
      assert.match(again.stderr, /output_exists:/);
      assert.ok((await fs.readFile(f.out)).equals(Buffer.from(f.expected[kind])));
    },
  );

test('a killed build can leave private staging but never occupies the requested bundle name', async (t) => {
  const f = await fixture(t),
    first = f.start('build', 'pause');
  try {
    const [notice] = await Promise.race([
      once(first.proc, 'message', { signal: AbortSignal.timeout(20_000) }),
      first.ended.then((r) => {
        throw new Error('Build exited before writing the fixture prefix: ' + r.stderr);
      }),
    ]);
    assert.deepEqual(notice, { point: 'written-prefix' });
    await missing(f.out);
  } finally {
    first.proc.kill('SIGKILL');
    await first.ended;
  }
  await missing(f.out);
  const retry = await f.start('build').ended;
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal((await readReviewedBundle(f.out)).digest, f.version);
});

test('different export commands racing without hard links cannot replace one another', async (t) => {
  const f = await fixture(t),
    writers = ['build', 'integration'] as const;
  const results = await Promise.all(writers.map((kind) => f.start(kind, 'no-links').ended));
  assert.deepEqual(
    results.map((r) => r.code).sort(),
    [0, 1],
    results.map((r) => r.stderr).join('\n'),
  );
  const winner = results.findIndex((r) => r.code === 0);
  assert.ok((await fs.readFile(f.out)).equals(Buffer.from(f.expected[writers[winner]!])));
  assert.equal(results[1 - winner]!.stdout, '');
  assert.match(results[1 - winner]!.stderr, /output_exists:/);
  assert.deepEqual(
    (await fs.readdir(f.outputDir)).map((s) => s.normalize()),
    [path.basename(f.out).normalize()],
  );
});

test('export refuses a late writer, and cannot treat independently written equal bytes as its own receipt', async (t) => {
  const f = await fixture(t);
  for (const fault of ['late-writer', 'independent-copy', 'lost-ack', 'lost-move-ack']) {
    const out = path.join(f.outputDir, fault),
      result = await f.start('fmt', fault, out).ended;
    const ours = fault.startsWith('lost-');
    assert.equal(result.code, ours ? 0 : 1, result.stderr);
    assert.equal(!!result.stdout, ours);
    assert.equal(
      await fs.readFile(out, 'utf8'),
      fault === 'late-writer' ? 'other writer' : f.expected.fmt,
    );
  }
});

test('an unavailable exclusive export reports a complete recoverable bundle but no success receipt', async (t) => {
  const f = await fixture(t),
    r = await f.start('build', 'no-primitives').ended;
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /output_publish_unavailable:/);
  await missing(f.out);
  const [folder, ...rest] = await fs.readdir(f.outputDir);
  assert.ok(folder?.startsWith('.oaa-export-'));
  assert.equal(rest.length, 0);
  const saved = path.join(f.outputDir, folder!, 'part');
  assert.ok(r.stderr.includes(JSON.stringify(saved)), r.stderr);
  assert.equal((await readReviewedBundle(saved)).digest, f.version);
  const retry = await f.start('build').ended;
  assert.equal(retry.code, 0, retry.stderr);
  assert.ok((await fs.readFile(f.out)).equals(await fs.readFile(saved)));
});

test('stdout-only format and decompile do not stage or create an output path', async (t) => {
  const f = await fixture(t);
  for (const kind of ['fmt', 'decompile'] as const) {
    const r = await startOutputCli(f.args[kind], f.dir, f.out).ended;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, f.expected[kind]);
  }
  await missing(f.outputDir);
});

test('generated exports retain local filename checks and leave existing directories untouched', async (t) => {
  const f = await fixture(t);
  const bad = path.join(f.outputDir, 'x'.repeat(241));
  assert.match((await f.start('fmt', '', bad).ended).stderr, /invalid_path:/);
  await missing(f.outputDir);
  await fs.mkdir(f.outputDir);
  const occupied = await f.start('decompile', '', f.outputDir).ended;
  assert.equal(occupied.code, 1);
  assert.equal(occupied.stdout, '');
  assert.deepEqual(await fs.readdir(f.outputDir), []);
});

test('an existing link is not followed or replaced by a generated export', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.outputDir);
  const userFile = path.join(f.dir, 'existing');
  await fs.writeFile(userFile, 'original');
  try {
    await fs.symlink(userFile, f.out, 'file');
  } catch (e) {
    if (process.platform !== 'win32' || (e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    t.skip('Windows account cannot create a fixture symlink');
    return;
  }
  const linked = await f.start('integration').ended;
  assert.equal(linked.code, 1);
  assert.equal(linked.stdout, '');
  assert.match(linked.stderr, /invalid_path:/);
  assert.equal((await fs.lstat(f.out)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(userFile, 'utf8'), 'original');
});
