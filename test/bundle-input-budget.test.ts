import assert from 'node:assert/strict';
import { constants, type Dirent } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { canonical, sha } from '../src/core/util.js';
import { buildBundle, validateBundle } from '../src/lang/bundle.js';
import { agent } from './helpers.js';

const cap = 8 * 1024 * 1024;
const tooLarge = { code: 'bundle_too_large', status: 413 };
const note = Buffer.from('---\nname: note\ndescription: Local notes\n---\nNote.\n');

async function fixture(t: TestContext, names: string[]) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'oaa-bundle-room-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const def = path.join(dir, 'definition.json');
  await fs.writeFile(def, JSON.stringify({ ...agent(), files: names }));
  return {
    dir,
    def,
    file: (name: string) => path.join(dir, name),
    build: (skills: string[] = []) => buildBundle(def, skills),
  };
}

type Observations = { opened: string[]; read: Map<string, number> };
async function observe(
  t: TestContext,
  dir: string,
  check: (seen: Observations) => Promise<void>,
  hooks: { onOpened?: (name: string, handle: FileHandle) => void; entryLastIn?: string } = {},
) {
  const seen: Observations = { opened: [], read: new Map() };
  const open = fs.open,
    readdir = fs.readdir;
  const opening = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const [file, flags] = args;
    const local =
      typeof file === 'string' &&
      file.startsWith(dir + path.sep) &&
      typeof flags === 'number' &&
      !(flags & (constants.O_WRONLY | constants.O_RDWR))
        ? path.relative(dir, file).split(path.sep).join('/')
        : undefined;
    if (local) seen.opened.push(local);
    const h = await open(...args);
    if (local) {
      const read = h.read.bind(h);
      t.mock.method(h, 'read', async (...args: Parameters<typeof read>) => {
        const result = await read(...args);
        seen.read.set(local, (seen.read.get(local) ?? 0) + result.bytesRead);
        return result;
      });
      hooks.onOpened?.(local, h);
    }
    return h;
  });
  const listing = hooks.entryLastIn
    ? t.mock.method(fs, 'readdir', async (...args: Parameters<typeof readdir>) => {
        const result = await readdir(...args);
        if (args[0] !== hooks.entryLastIn) return result;
        const entries = result as unknown as Dirent[];
        return [
          ...entries.filter((e) => e.name !== 'SKILL.md'),
          ...entries.filter((e) => e.name === 'SKILL.md'),
        ];
      })
    : undefined;
  syncBuiltinESMExports();
  try {
    await check(seen);
  } finally {
    opening.mock.restore();
    listing?.mock.restore();
    syncBuiltinESMExports();
  }
}

test('an over-budget file is refused from its open size before its body or the next path is read', async (t) => {
  const f = await fixture(t, ['first.bin', 'second.bin', 'not-present.txt']);
  await fs.writeFile(f.file('first.bin'), Buffer.alloc(cap / 2, 65));
  await fs.writeFile(f.file('second.bin'), Buffer.alloc(cap / 2 + 1, 66));
  await observe(t, f.dir, async (seen) => {
    await assert.rejects(f.build(), tooLarge);
    assert.deepEqual(seen.opened, ['first.bin', 'second.bin']);
    assert.equal(seen.read.get('first.bin'), cap / 2);
    assert.equal(seen.read.has('second.bin'), false);
  });
});

test('a growing file is measured against remaining bundle bytes, not a fresh per-file budget', async (t) => {
  const f = await fixture(t, ['first.bin', 'live.txt', 'not-present.txt']);
  await fs.writeFile(f.file('first.bin'), Buffer.alloc(cap - 3, 65));
  await fs.writeFile(f.file('live.txt'), 'AB');
  let appended = false;
  await observe(
    t,
    f.dir,
    async (seen) => {
      await assert.rejects(f.build(), tooLarge);
      assert.equal(appended, true);
      assert.equal(seen.read.get('live.txt'), 4);
      assert.deepEqual(seen.opened, ['first.bin', 'live.txt']);
    },
    {
      onOpened(name, h) {
        if (name !== 'live.txt') return;
        const stat = h.stat.bind(h);
        t.mock.method(h, 'stat', async (...args: Parameters<typeof stat>) => {
          const size = await stat(...args);
          if (!appended) {
            appended = true;
            await fs.appendFile(f.file(name), 'CDEFG');
          }
          return size;
        });
      },
    },
  );
});

test('explicit assets, captured skill entries and nested files share one budget regardless of directory order', async (t) => {
  const f = await fixture(t, ['part.bin']),
    skill = f.file('notes'),
    nested = 'notes/refs/extra';
  await fs.mkdir(f.file('notes/refs'), { recursive: true });
  await fs.writeFile(f.file('part.bin'), Buffer.alloc(cap - note.length, 65));
  await fs.writeFile(f.file('notes/SKILL.md'), note);
  await fs.writeFile(f.file(nested), '');
  const exact = await f.build([skill]);
  assert.equal(exact.files.length, 3);
  assert.equal(
    exact.files.reduce((n, file) => n + Buffer.byteLength(file.content, 'base64'), 0),
    cap,
  );
  assert.equal(exact.files.find((file) => file.path === 'skills/note/SKILL.md')?.sha256, sha(note));
  await fs.writeFile(f.file(nested), 'X');
  await observe(
    t,
    f.dir,
    async (seen) => {
      await assert.rejects(f.build([skill]), tooLarge);
      assert.deepEqual(seen.opened, ['part.bin', 'notes/SKILL.md', nested]);
      assert.equal(seen.read.get('notes/SKILL.md'), note.length);
      assert.equal(seen.read.has(nested), false);
    },
    { entryLastIn: skill },
  );
});

test('a tighter package allowance preserves file, path and I/O errors', async (t) => {
  const f = await fixture(t, ['part.bin', 'item']);
  await fs.writeFile(f.file('part.bin'), Buffer.alloc(cap, 65));
  await assert.rejects(f.build(), { code: 'ENOENT' });
  await fs.mkdir(f.file('item'));
  await assert.rejects(f.build(), { code: 'invalid_file', status: 413 });
  await fs.rmdir(f.file('item'));
  await fs.writeFile(f.file('item'), '');
  await fs.truncate(f.file('item'), cap + 1);
  await assert.rejects(f.build(), { code: 'invalid_file', status: 413 });
  await fs.truncate(f.file('item'), 0);
  await observe(
    t,
    f.dir,
    async () => {
      await assert.rejects(f.build(), { code: 'EIO' });
    },
    {
      onOpened(name, h) {
        if (name === 'item')
          t.mock.method(h, 'stat', async () => {
            throw Object.assign(new Error('fixture I/O'), { code: 'EIO' });
          });
      },
    },
  );
});

test('empty assets take slots and future skill entries keep theirs at the 500-file limit', async (t) => {
  const names = Array.from({ length: 499 }, (_, i) => 'f' + i),
    f = await fixture(t, names),
    skill = f.file('notes');
  for (let i = 0; i < names.length; i += 16)
    await Promise.all(names.slice(i, i + 16).map((name) => fs.writeFile(f.file(name), '')));
  await fs.mkdir(skill);
  await fs.writeFile(f.file('notes/SKILL.md'), note);
  assert.equal((await f.build([skill])).files.length, 500);
  await fs.writeFile(f.file('notes/extra'), '');
  await observe(
    t,
    f.dir,
    async (seen) => {
      await assert.rejects(f.build([skill]), { code: 'bundle_too_large', status: 400 });
      assert.equal(seen.opened.length, 500);
      assert.equal(seen.opened.includes('notes/extra'), false);
    },
    { entryLastIn: skill },
  );
  await fs.writeFile(f.def, JSON.stringify({ ...agent(), files: [...names, 'absent'] }));
  await observe(t, f.dir, async (seen) => {
    await assert.rejects(f.build([skill]), { code: 'bundle_too_large', status: 400 });
    assert.deepEqual(seen.opened, []);
  });
  await fs.writeFile(f.def, JSON.stringify({ ...agent(), files: names.slice(1) }));
  await observe(
    t,
    f.dir,
    async (seen) => {
      await assert.rejects(f.build([skill, f.file('future-skill')]), {
        code: 'bundle_too_large',
        status: 400,
      });
      assert.equal(seen.opened.length, 499);
      assert.equal(seen.opened.includes('notes/extra'), false);
    },
    { entryLastIn: skill },
  );
});

test('received bundles independently stop at the decoded limit and still verify in-budget contents', () => {
  const data = Buffer.alloc(cap / 2, 65),
    other = Buffer.alloc(cap / 2 + 1, 66);
  const part = (path: string, b: Buffer) => ({
    path,
    content: b.toString('base64'),
    sha256: sha(b),
  });
  const wrong = { path: 'end.txt', content: 'QQ==', sha256: '0'.repeat(64) };
  const bundle = (files: ReturnType<typeof part>[]) => ({
    format: 'oaa.bundle.v1',
    agent: agent(),
    files,
    digest: '0'.repeat(64),
  });
  assert.throws(() => validateBundle(bundle([part('a', data), part('b', other), wrong])), tooLarge);
  assert.throws(() => validateBundle(bundle([wrong])), { code: 'bundle_integrity' });
  assert.throws(() => validateBundle(bundle([{ ...part('a', Buffer.from('A')), content: 'QQ' }])), {
    code: 'bundle_integrity',
  });
});

test('a small remaining allowance needs only one base64 group to refuse, never to certify the rest', (t) => {
  const data = Buffer.alloc(cap - 1, 65),
    extra = Buffer.alloc(2048, 66);
  const first = { path: 'first', content: data.toString('base64'), sha256: sha(data) };
  const second = { path: 'second', content: extra.toString('base64'), sha256: sha(extra) };
  const raw = {
    format: 'oaa.bundle.v1',
    agent: agent(),
    files: [first, second],
    digest: '0'.repeat(64),
  };
  const sizes: number[] = [];
  const from = Buffer.from;
  t.mock.method(Buffer, 'from', (...args: unknown[]) => {
    const [input, encoding] = args;
    if (
      encoding === 'base64' &&
      typeof input === 'string' &&
      input.startsWith('QkJC') &&
      second.content.startsWith(input)
    )
      sizes.push(input.length);
    return Reflect.apply(from, Buffer, args);
  });
  assert.throws(() => validateBundle(raw), tooLarge);
  assert.deepEqual(sizes, [4]);
  raw.files[1] = { path: 'second', content: 'QQ==QQ==', sha256: sha('A') };
  assert.throws(() => validateBundle(raw), { code: 'bundle_integrity' });
});

test('the 12 MiB JSON envelope still counts native UTF-8 and escaping independently of asset bytes', () => {
  const body = Buffer.alloc(cap, 65),
    def = agent({ outputSchema: { type: 'string', description: '\u7b14\u8bb0\n"' } });
  const content = {
    format: 'oaa.bundle.v1',
    agent: def,
    files: [{ path: 'image.bin', content: body.toString('base64'), sha256: sha(body) }],
  };
  const raw = { ...content, digest: '0'.repeat(64) },
    wire = 12 * 1024 * 1024,
    schema = def.outputSchema!;
  const missing = wire - Buffer.byteLength(JSON.stringify(raw));
  schema.description = String(schema.description) + 'x'.repeat(missing);
  raw.digest = sha(canonical(content));
  assert.equal(Buffer.byteLength(JSON.stringify(raw)), wire);
  assert.equal(validateBundle(raw).digest, raw.digest);
  schema.description = String(schema.description) + 'x';
  assert.throws(() => validateBundle(raw), tooLarge);
});
