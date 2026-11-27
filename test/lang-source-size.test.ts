import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, { type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildBundle } from '../src/lang/bundle.js';
import {
  compileOaaLang,
  diagnoseOaaFile,
  diagnoseOaaLang,
  formatOaaLang,
  readOaaSourceFile,
  tokenizeOaaLang,
} from '../src/lang/lang.js';
import { setup } from './helpers.js';

const bytes = 524_288,
  oldUnits = 512_000;
const base = 'agent "agent/source" { model = "fixture" }\n',
  prefix = base + '//';
const exact = prefix.padEnd(bytes, 'a');
const mixed = prefix.padEnd(bytes - 3, 'a') + '\u6587';
const legacy = prefix.padEnd(oldUnits, '\u6587');
const sizeFault = { code: 'oaa_syntax_error' };
const run = promisify(execFile);
async function temporary(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'oaa-source-size-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('the public source limit is inclusive in UTF-8 without dropping old UTF-16 sources', () => {
  assert.equal(Buffer.byteLength(mixed), bytes);
  assert.ok(
    mixed.length > oldUnits && legacy.length === oldUnits && Buffer.byteLength(legacy) > bytes,
  );
  const expected = compileOaaLang(base);
  for (const text of [exact, mixed, legacy, prefix.padEnd(oldUnits - 2, '\u6587') + '\u{1f4dd}']) {
    assert.deepEqual(compileOaaLang(text), expected);
    assert.equal(formatOaaLang(text), formatOaaLang(base));
    assert.equal(diagnoseOaaLang(text).valid, true);
  }
  for (const text of [exact + 'a', mixed + 'a', legacy + 'a']) {
    assert.throws(() => tokenizeOaaLang(text), sizeFault);
    assert.throws(() => compileOaaLang(text), sizeFault);
    assert.equal(diagnoseOaaLang(text).diagnostics[0]?.code, sizeFault.code);
  }
});

test('gateway compile and publish use the same boundary and retain field-level refusals', async (t) => {
  const s = await setup();
  t.after(() => s.cleanup());
  let version: string | undefined;
  for (const source of [exact, legacy, mixed, mixed + 'a', legacy + 'a', '']) {
    const ok = source === exact || source === legacy || source === mixed;
    for (const route of ['/v1/lang/compile', '/v1/agents/publish-oaa']) {
      const r = await s.request('POST', route, { source }),
        body = r.json();
      assert.equal(r.statusCode, ok ? 200 : 400, r.body);
      if (!ok) {
        assert.equal(body.error.code, 'invalid_request');
        assert.equal(body.error.param, 'source');
      } else if (route.endsWith('/compile')) assert.equal(body.valid, true);
      else {
        version ??= body.version;
        assert.equal(body.version, version);
      }
    }
  }
  assert.equal(s.store.bundle('owner', 'agent/source').digest, version);
});

test('selected source retains split UTF-8, a BOM and legacy replacement characters', async (t) => {
  const f = path.join(await temporary(t), 'decode.oaa');
  // Split a four-byte scalar at the read window, and end with a partial three-byte sequence.
  const raw = Buffer.concat([
    Buffer.from('\ufeff'),
    Buffer.alloc(65532, 32),
    Buffer.from('\u{1f4dd}'),
    Buffer.from([0xff, 0xe2, 0x82]),
  ]);
  await fs.writeFile(f, raw);
  assert.equal(await readOaaSourceFile(f), raw.toString('utf8'));
  const expanded = Buffer.concat([
    Buffer.from(prefix),
    Buffer.alloc(bytes - prefix.length - 1, 97),
    Buffer.from([0xff]),
  ]);
  assert.equal(expanded.length, bytes);
  assert.ok(Buffer.byteLength(expanded.toString('utf8')) > bytes);
  await fs.writeFile(f, expanded);
  await assert.rejects(readOaaSourceFile(f), sizeFault);
  assert.deepEqual(await diagnoseOaaFile(f), diagnoseOaaLang(expanded.toString('utf8')));
});

test('source intake rejects known impossible files without a body read and meters growth on the opened descriptor', async (t) => {
  const f = path.join(await temporary(t), 'growing.oaa');
  await fs.writeFile(f, '');
  await fs.truncate(f, 3 * oldUnits + 1);
  let opened: FileHandle | undefined,
    readBytes = 0,
    grow = false;
  const open = fs.open;
  const hooked = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const h = await open(...args);
    if (args[0] !== f) return h;
    opened = h;
    const stat = h.stat.bind(h),
      read = h.read.bind(h);
    t.mock.method(h, 'stat', async (...args: Parameters<typeof stat>) => {
      const result = await stat(...args);
      if (grow) await fs.writeFile(f, exact + 'unread tail');
      return result;
    });
    t.mock.method(h, 'read', async (...args: Parameters<typeof read>) => {
      const r = await read(...args);
      readBytes += r.bytesRead;
      return r;
    });
    return h;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(readOaaSourceFile(f), sizeFault);
    assert.equal(readBytes, 0);
    assert.equal(opened?.fd, -1);
    await fs.truncate(f, 0);
    grow = true;
    await assert.rejects(readOaaSourceFile(f), sizeFault);
    assert.equal(readBytes, bytes + 1);
    assert.equal(opened?.fd, -1);
  } finally {
    hooked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('CLI check keeps its JSON report; an over-limit format or build does not create an export', async (t) => {
  const dir = await temporary(t),
    f = path.join(dir, 'sample.oaa'),
    out = path.join(dir, 'output');
  const cli = path.resolve('dist/src/cli.js');
  await fs.writeFile(f, mixed);
  assert.equal(JSON.parse((await run(process.execPath, [cli, 'check', f])).stdout).valid, true);
  assert.equal((await run(process.execPath, [cli, 'fmt', f])).stdout, formatOaaLang(base));
  assert.deepEqual((await buildBundle(f)).agent, compileOaaLang(base).agent);
  await fs.truncate(f, 3 * oldUnits + 1);
  const checked = await run(process.execPath, [cli, 'check', f]).then(
    () => assert.fail('expected refusal'),
    (e) => e,
  );
  assert.equal(checked.code, 1);
  const report = JSON.parse(checked.stdout);
  assert.equal(report.valid, false);
  assert.equal(report.diagnostics[0].code, sizeFault.code);
  for (const cmd of ['build', 'fmt']) {
    await assert.rejects(run(process.execPath, [cli, cmd, f, '--out', out]), {
      code: 1,
      stderr: /oaa_syntax_error/,
    });
    await assert.rejects(fs.lstat(out), { code: 'ENOENT' });
  }
  await assert.rejects(diagnoseOaaFile(path.join(dir, 'absent')), { code: 'ENOENT' });
});

test(
  'an explicitly selected source can still be a symlink or a pipe',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = await temporary(t),
      f = path.join(dir, 'file'),
      alias = path.join(dir, 'alias.oaa'),
      pipe = path.join(dir, 'in.oaa');
    await fs.writeFile(f, mixed);
    await fs.symlink(f, alias);
    assert.deepEqual((await buildBundle(alias)).agent, compileOaaLang(base).agent);
    await run('mkfifo', [pipe]);
    const module = pathToFileURL(path.resolve('dist/src/lang/lang.js')).href;
    const code = `import fs from 'node:fs/promises'; import {readOaaSourceFile} from ${JSON.stringify(module)};
    const [text] = await Promise.all([readOaaSourceFile(process.argv[1]), fs.writeFile(process.argv[1], 'piped')]);
    const refused = readOaaSourceFile(process.argv[1]).then(() => 'accepted', e => e.code);
    const writer = await fs.open(process.argv[1], 'w');
    try {
      const input = Buffer.alloc(524288, 97); input[input.length - 1] = 0xff;
      await writer.writeFile(input);
      // The final byte expands to U+FFFD. Both decoded limits are already exceeded, without EOF.
      process.stdout.write(text + ':' + await refused);
    } finally { await writer.close(); }`;
    assert.equal(
      (
        await run(process.execPath, ['--input-type=module', '-e', code, pipe], {
          timeout: 15000,
          killSignal: 'SIGKILL',
        })
      ).stdout,
      'piped:oaa_syntax_error',
    );
  },
);
