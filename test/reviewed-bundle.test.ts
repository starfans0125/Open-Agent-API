import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, { type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import { formatReviewedBundle, readReviewedBundle } from '../src/client/reviewed-bundle.js';
import { canonical, sha } from '../src/core/util.js';
import { buildBundle, makeBundle } from '../src/lang/bundle.js';
import { agent, setup, token } from './helpers.js';

const exec = promisify(execFile);
const wire = 12 * 1024 * 1024,
  cli = path.resolve('dist/src/cli.js');
const run = (...args: string[]) => exec(process.execPath, [cli, ...args], { timeout: 60_000 });

async function observeFile<T>(
  t: TestContext,
  file: string,
  observe: (h: FileHandle) => void,
  work: () => Promise<T>,
) {
  const open = fs.open;
  const spy = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const h = await open(...args);
    if (args[0] === file) observe(h);
    return h;
  });
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
}

test('ordinary CLI builds preserve the two-space review layout and final newline', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'oaa-review-text-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const def = path.join(dir, 'def.json'),
    out = path.join(dir, 'artifact.json');
  await fs.writeFile(def, JSON.stringify(agent()));
  const expected = await buildBundle(def);
  await run('build', def, '--out', out);
  assert.equal(await fs.readFile(out, 'utf8'), JSON.stringify(expected, null, 2) + '\n');
  await assert.rejects(run('build', def, '--out', out));
  assert.equal(await fs.readFile(out, 'utf8'), JSON.stringify(expected, null, 2) + '\n');
});

test('a maximum-size reviewed bundle round-trips without re-reading its sources or raising the wire limit', async (t) => {
  const s = await setup();
  t.after(s.cleanup);
  const p = (name: string) => path.join(s.dir, name),
    def = p('definition.json'),
    built = p('built.json'),
    legacy = p('legacy.json');
  const image = p('asset.bin'),
    tokenFile = p('review.token');
  const input = {
    ...agent({ outputSchema: { type: 'string', description: 'A\n"\u7b14\u8bb0' } }),
    files: ['asset.bin'],
  };
  await fs.writeFile(image, Buffer.alloc(8 * 1024 * 1024, 65));
  await fs.writeFile(def, JSON.stringify(input));
  const seedBytes = Buffer.byteLength(JSON.stringify(await buildBundle(def)));
  input.outputSchema!.description =
    String(input.outputSchema!.description) + 'x'.repeat(wire - seedBytes);
  await fs.writeFile(def, JSON.stringify(input));
  const bundle = await buildBundle(def);
  assert.equal(Buffer.byteLength(JSON.stringify(bundle)), wire);
  await fs.writeFile(legacy, JSON.stringify(bundle, null, 2) + '\n');
  assert.ok((await fs.stat(legacy)).size > wire);
  const version = JSON.parse((await run('build', def, '--out', built)).stdout).version;
  assert.equal(version, bundle.digest);
  await fs.unlink(def);
  await fs.unlink(image);
  await fs.writeFile(tokenFile, token, { mode: 0o600 });
  let requests = 0;
  s.app.server.on('request', (req) => {
    if (req.method === 'POST' && req.url === '/v1/agents/publish') requests++;
  });
  const url = await s.listen();
  const publish = (file: string, ...args: string[]) =>
    run('publish-bundle', file, '--url', url, '--token-file', tokenFile, ...args);
  await t.test(
    'new output fits the existing source ceiling, even without room for a newline',
    async () => {
      const bytes = await fs.readFile(built);
      assert.equal(bytes.length, wire);
      assert.ok(
        bytes.equals(Buffer.from(JSON.stringify(bundle))),
        'emitted the complete compact representation',
      );
      const reply = JSON.parse((await publish(built, '--if-absent')).stdout);
      assert.equal(reply.version, version);
      assert.equal(s.store.bundle('owner', 'agent/test').digest, version);
    },
  );
  await t.test(
    'previous native two-space output is accepted under its original digest',
    async () => {
      assert.equal(JSON.parse((await publish(legacy)).stdout).version, version);
      assert.equal(s.store.bundle('owner', 'agent/test').digest, version);
    },
  );
  await t.test('the final newline is retained only when it fits', () => {
    const schema = bundle.agent.outputSchema!,
      source = String(schema.description);
    schema.description = source.slice(0, -1);
    try {
      const reviewed = makeBundle(bundle.agent, bundle.files);
      const compact = JSON.stringify(reviewed);
      assert.equal(Buffer.byteLength(compact), wire - 1);
      const rendered = formatReviewedBundle(reviewed);
      assert.equal(Buffer.byteLength(rendered), wire);
      assert.ok(rendered.endsWith('\n') && rendered.slice(0, -1) === compact);
      const indentOverhead = Buffer.byteLength(JSON.stringify(bundle, null, 2)) - wire;
      schema.description = String(schema.description).slice(0, -indentOverhead);
      const fitsIndented = makeBundle(bundle.agent, bundle.files);
      const pretty = JSON.stringify(fitsIndented, null, 2);
      assert.equal(Buffer.byteLength(pretty), wire);
      assert.ok(
        formatReviewedBundle(fitsIndented) === pretty,
        'keep the pretty file when only its newline is too large',
      );
    } finally {
      schema.description = source;
    }
  });
  await t.test(
    'neither semantic overflow nor a changed reviewed digest is forwarded as a publication',
    async () => {
      assert.equal(requests, 2);
      const bad = p('changed.json');
      const metadata = bundle.agent.outputSchema!,
        text = String(metadata.description);
      metadata.description = text + 'x';
      await fs.writeFile(bad, JSON.stringify(bundle, null, 2) + '\n');
      await assert.rejects(
        publish(bad),
        (e: Error & { stderr?: string }) => !!e.stderr?.includes('bundle_too_large:'),
      );
      metadata.description = text;
      await fs.writeFile(
        bad,
        JSON.stringify({ ...bundle, digest: '0'.repeat(64) }, null, 2) + '\n',
      );
      await assert.rejects(
        publish(bad),
        (e: Error & { stderr?: string }) => !!e.stderr?.includes('bundle_integrity:'),
      );
      assert.equal(s.store.bundle('owner', 'agent/test').digest, version);
      assert.equal(requests, 2);
    },
  );
});

test('a deeply indented legacy artifact larger than twice the protocol limit is read in one bounded pass', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'oaa-legacy-layout-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let example: unknown = Array.from({ length: 120000 }, (_, i) => i);
  for (let i = 0; i < 60; i++) example = { row: example };
  const bytes = Buffer.alloc(8 * 1024 * 1024, 65);
  const content = {
    format: 'oaa.bundle.v1',
    agent: agent({ outputSchema: { type: 'string', examples: [example] } }),
    files: [{ path: 'asset.bin', content: bytes.toString('base64'), sha256: sha(bytes) }],
  };
  const digest = sha(canonical(content)),
    raw = { ...content, digest };
  assert.ok(Buffer.byteLength(JSON.stringify(raw)) <= wire);
  const file = path.join(dir, 'review.json');
  await fs.writeFile(file, JSON.stringify(raw, null, 2) + '\n');
  const size = (await fs.stat(file)).size;
  assert.ok(size > 2 * wire);
  let opens = 0,
    observed = 0,
    eof = false;
  const checked = await observeFile(
    t,
    file,
    (h) => {
      opens++;
      const read = h.read.bind(h);
      t.mock.method(h, 'read', async (...params: Parameters<typeof read>) => {
        const result = await read(...params);
        observed += result.bytesRead;
        eof = result.bytesRead === 0;
        return result;
      });
    },
    () => readReviewedBundle(file),
  );
  assert.equal(checked.digest, digest);
  assert.equal(opens, 1);
  assert.equal(observed, size);
  assert.equal(eof, true);
});

test('the review follows one descriptor to EOF and does not substitute a later save at the same name', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'oaa-review-rename-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'edited.json'),
    first = makeBundle(agent()),
    second = makeBundle(agent({ description: 'Later save' }));
  const original = JSON.stringify(first);
  await fs.writeFile(file, original.slice(0, 5));
  let opened: FileHandle | undefined,
    switched = false;
  const reviewed = await observeFile(
    t,
    file,
    (h) => {
      opened = h;
      const stat = h.stat.bind(h);
      t.mock.method(h, 'stat', async (...args: Parameters<typeof stat>) => {
        const before = await stat(...args);
        if (!switched) {
          switched = true;
          await fs.appendFile(file, original.slice(5));
          await fs.rename(file, file + '.previous');
          await fs.writeFile(file, JSON.stringify(second));
        }
        return before;
      });
    },
    () => readReviewedBundle(file),
  );
  assert.equal(switched, true);
  assert.equal(opened?.fd, -1);
  assert.equal(reviewed.digest, first.digest);
  assert.equal((await readReviewedBundle(file)).digest, second.digest);
});

test('an inadmissible source or a failed read closes its handle without returning a reviewed prefix', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'oaa-review-fault-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bundle.json');
  await fs.writeFile(file, JSON.stringify(makeBundle(agent())));
  for (const mode of ['size', 'io'] as const) {
    let opened: FileHandle | undefined,
      reads = 0;
    await assert.rejects(
      observeFile(
        t,
        file,
        (h) => {
          opened = h;
          if (mode === 'size') {
            const stat = h.stat.bind(h);
            t.mock.method(h, 'stat', async (...args: Parameters<typeof stat>) => {
              const s = await stat(...args);
              return Object.assign(s!, { size: Number.MAX_SAFE_INTEGER });
            });
          }
          const read = h.read.bind(h);
          t.mock.method(
            h,
            'read',
            async (b: Buffer, off: number, _len: number, pos: number | null) => {
              if (++reads === 1 && mode === 'io') return read(b, off, 2, pos);
              throw Object.assign(new Error('fixture I/O'), { code: 'EIO' });
            },
          );
        },
        () => readReviewedBundle(file),
      ),
      { code: mode === 'size' ? 'invalid_file' : 'EIO' },
    );
    assert.equal(reads, mode === 'size' ? 0 : 2);
    assert.equal(opened?.fd, -1);
  }
});

test('physical line endings and split UTF-8 remain JSON data or token boundaries as appropriate', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'oaa-review-chunks-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.json'),
    window = 1024 * 1024;
  const b = makeBundle(agent({ description: '\u754c  \\"note\\n\\t\n  end' }));
  const formatted = JSON.stringify(b, null, 2).replaceAll('\n', '\r\n');
  const head = ' '.repeat(window - 1) + '\r\n';
  const width = Buffer.byteLength(formatted.slice(0, formatted.indexOf('\u754c')));
  await fs.writeFile(file, head + '\t'.repeat(2 * window - 1 - head.length - width) + formatted);
  const read = await readReviewedBundle(file);
  assert.equal(read.digest, b.digest);
  assert.equal(read.agent.description, b.agent.description);
  for (const broken of ['tr\n  ue', '1\r\n   2', '"fixture-only-line\n   broken"']) {
    await fs.writeFile(file, head + broken);
    await assert.rejects(
      readReviewedBundle(file),
      (e: NodeJS.ErrnoException) =>
        e.code === 'invalid_manifest' && !e.message.includes('fixture-only-line'),
    );
  }
  // A lossy decoder could turn a damaged byte into the signed replacement character.
  const replacement = Buffer.from(JSON.stringify(makeBundle(agent({ description: '\uFFFD' }))));
  const at = replacement.indexOf(Buffer.from('\uFFFD'));
  assert.ok(at >= 0);
  await fs.writeFile(
    file,
    Buffer.concat([replacement.subarray(0, at), Buffer.from([255]), replacement.subarray(at + 3)]),
  );
  await assert.rejects(readReviewedBundle(file), { code: 'invalid_manifest', message: /UTF-8/ });
});
