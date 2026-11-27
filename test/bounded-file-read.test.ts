import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  truncate,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readBounded } from '../src/core/util.js';

type Read = (
  this: FileHandle,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number | null,
) => Promise<{ bytesRead: number; buffer: Buffer }>;
let notedRoundedIdentity = false;
async function regular(t: TestContext, content: Buffer | string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'oaa-bounded-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const name = 'sample',
    file = path.join(dir, name);
  await writeFile(file, content);
  const sample = await open(file, 'r'),
    id = await sample.stat({ bigint: true });
  const proto = Object.getPrototypeOf(sample) as { stat: FileHandle['stat']; read: Read };
  await sample.close();
  const watch = (onSize?: () => Promise<void>, onRead?: (read: Read) => Read) => {
    let opened: FileHandle | undefined;
    const stat = proto.stat;
    t.mock.method(
      proto,
      'stat',
      async function (this: FileHandle, ...args: Parameters<typeof stat>) {
        const result = await stat.apply(this, args);
        if (!opened && result) {
          // A numeric inode may already have lost bits. Match like-for-like observations
          // before scheduling the writer, without changing the stat returned to the reader.
          const identity = await stat.call(this, { bigint: true });
          if (identity?.dev === id.dev && identity.ino === id.ino) {
            if (
              !notedRoundedIdentity &&
              (BigInt(result.ino) !== id.ino || BigInt(result.dev) !== id.dev)
            ) {
              notedRoundedIdentity = true;
              t.diagnostic(
                'The numeric stat did not preserve this fixture file ID; matched the exact ID.',
              );
            }
            opened = this;
            await onSize?.();
          }
        }
        return result;
      },
    );
    if (onRead) {
      const read = proto.read,
        intercept = onRead(read);
      t.mock.method(proto, 'read', function (this: FileHandle, ...args: Parameters<Read>) {
        return (this === opened ? intercept : read).apply(this, args);
      });
    }
    return () => {
      assert.ok(opened, 'the fixture descriptor was inspected');
      assert.equal(opened.fd, -1);
    };
  };
  return { dir, name, file, watch, read: (max?: number) => readBounded(dir, name, max) };
}

const tooLarge = { code: 'invalid_file', status: 413 };
const exact = (actual: Buffer, expected: Buffer | string) => {
  const wanted = typeof expected === 'string' ? Buffer.from(expected) : expected;
  assert.equal(actual.length, wanted.length);
  assert.ok(actual.equals(wanted), 'returned file bytes differ');
  assert.equal(actual.byteOffset, 0);
  assert.equal(actual.buffer.byteLength, actual.length);
};

test('growth past a local byte limit is refused, and only one excess byte is read', async (t) => {
  const f = await regular(t, 'AB');
  const seen: number[] = [];
  const closed = f.watch(
    () => appendFile(f.file, 'CDEFGHIJ'),
    (read) =>
      async function (buf, off, len, pos) {
        const next = await read.call(this, buf, off, Math.min(len, 2), pos);
        seen.push(next.bytesRead);
        return next;
      },
  );
  await assert.rejects(f.read(4), tooLarge);
  assert.equal(
    seen.reduce((a, b) => a + b, 0),
    5,
  );
  closed();
});

test('the opened file size is a hint: under-budget appends and short reads continue until EOF', async (t) => {
  const f = await regular(t, 'AB');
  const seen: number[] = [];
  const closed = f.watch(
    () => appendFile(f.file, 'CDEF'),
    (read) =>
      async function (buf, off, len, pos) {
        const next = await read.call(this, buf, off, Math.min(1, len), pos);
        seen.push(next.bytesRead);
        return next;
      },
  );
  exact(await f.read(6), 'ABCDEF');
  assert.deepEqual(seen, [1, 1, 1, 1, 1, 1, 0]);
  closed();
});

test('a shrinking file returns only the bytes actually read, without spare backing capacity', async (t) => {
  const f = await regular(t, Buffer.alloc(100_000, 65));
  const closed = f.watch(() => truncate(f.file, 2));
  exact(await f.read(110_000), 'AA');
  closed();
});

test('an initially empty file can contain data by the time it is read', async (t) => {
  const f = await regular(t, '');
  const closed = f.watch(() => appendFile(f.file, 'X'));
  exact(await f.read(1), 'X');
  closed();
});

test('an append after observing an empty file cannot fit a zero budget', async (t) => {
  const f = await regular(t, '');
  const closed = f.watch(() => appendFile(f.file, 'N'));
  await assert.rejects(f.read(0), tooLarge);
  closed();
});

test('a stale large size is not allocated after the file shrinks', async (t) => {
  const f = await regular(t, 'AB');
  await truncate(f.file, 48 * 1024 * 1024);
  const length = 70_013;
  const expected = Buffer.alloc(length);
  expected.write('AB');
  const closed = f.watch(() => truncate(f.file, length));
  const allocate = Buffer.allocUnsafeSlow;
  t.mock.method(Buffer, 'allocUnsafeSlow', (n: number) => {
    assert.ok(n <= 1024 * 1024, 'a stale size alone is not grounds for a large reservation');
    return allocate(n);
  });
  exact(await f.read(64 * 1024 * 1024), expected);
  closed();
});

test('bytes remain ordered across growing blocks and a confirmed large regular file', async (t) => {
  for (const growing of [true, false])
    await t.test(growing ? 'initially empty' : 'known size', async (t) => {
      const expected = Buffer.alloc(growing ? 1_330_719 : 12 * 1024 * 1024 + 37);
      for (let i = 0; i < expected.length; i++) expected[i] = (i * 17 + (i % 61)) % 251;
      const f = await regular(t, growing ? '' : expected);
      let observed = 0,
        eof = false;
      const closed = f.watch(
        growing ? () => writeFile(f.file, expected) : undefined,
        (read) =>
          async function (buf, off, len, pos) {
            assert.ok(len > 0 && len <= 1024 * 1024 && len <= expected.length - observed + 1);
            const next = await read.call(
              this,
              buf,
              off,
              Math.min(len, growing ? 3181 : 488_519),
              pos,
            );
            observed += next.bytesRead;
            eof = next.bytesRead === 0;
            return next;
          },
      );
      exact(await f.read(expected.length), expected);
      assert.equal(observed, expected.length);
      assert.equal(eof, true);
      closed();
    });
});

test('zero is an exact budget; a known oversize file is refused without reading its body', async (t) => {
  const f = await regular(t, '');
  exact(await f.read(0), '');
  await writeFile(f.file, 'X');
  const closed = f.watch(undefined, () => async () => {
    throw new Error('unexpected body read');
  });
  await assert.rejects(f.read(0), tooLarge);
  closed();
});

test('invalid limits do not even create a missing read root', async (t) => {
  const f = await regular(t, 'X');
  const absent = path.join(f.dir, 'not-created');
  for (const limit of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(readBounded(absent, 'item', limit), { code: 'invalid_file', status: 400 });
  }
  await assert.rejects(lstat(absent), { code: 'ENOENT' });
  exact(await f.read(Number.MAX_SAFE_INTEGER), 'X');
});

test('a local I/O error closes the descriptor and never returns a prefix', async (t) => {
  const f = await regular(t, 'XY');
  let first = true;
  const closed = f.watch(
    undefined,
    (read) =>
      async function (buf, off, _len, pos) {
        if (!first) throw Object.assign(new Error('fixture read failed'), { code: 'EIO' });
        first = false;
        return read.call(this, buf, off, 1, pos);
      },
  );
  await assert.rejects(f.read(2), { code: 'EIO' });
  closed();
});

test('renaming the input does not switch the opened reader to a different file', async (t) => {
  const f = await regular(t, 'original');
  const closed = f.watch(async () => {
    await rename(f.file, path.join(f.dir, 'previous'));
    await writeFile(f.file, 'new file');
  });
  exact(await f.read(8), 'original');
  closed();
});

test('a directory is not admitted as a local file', async (t) => {
  const f = await regular(t, '');
  await mkdir(path.join(f.dir, 'folder'));
  await assert.rejects(readBounded(f.dir, 'folder', 32), tooLarge);
});

test(
  'a named pipe is rejected without waiting for a writer',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await regular(t, '');
    const fifo = path.join(f.dir, 'pipe');
    const run = promisify(execFile);
    await run('mkfifo', [fifo]);
    const module = pathToFileURL(path.resolve('dist/src/core/util.js')).href;
    const code = `import {readBounded} from ${JSON.stringify(module)};
    try { await readBounded(process.argv[1], 'pipe', 16); }
    catch (e) { console.log(e.code + ':' + e.status); }`;
    const result = await run(process.execPath, ['--input-type=module', '-e', code, f.dir], {
      timeout: 6000,
      killSignal: 'SIGKILL',
    });
    assert.equal(result.stdout.trim(), 'invalid_file:413');
  },
);
