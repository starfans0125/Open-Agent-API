import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { sha } from '../src/core/util.js';
import { buildBundle } from '../src/lang/bundle.js';
import { agent } from './helpers.js';

const entryName = 'SKILL.md';
const edition = (name: string, description: string) =>
  Buffer.from(`---\r\nname: ${name}\r\ndescription: ${description}\r\n---\r\n\r\nCaf\u00e9.\r\n`);

async function fixture(t: TestContext) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'oaa-skill-import-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const definition = path.join(dir, 'agent.json'),
    skill = path.join(dir, 'chosen');
  await fs.writeFile(definition, JSON.stringify(agent()));
  await fs.mkdir(skill);
  return { dir, definition, skill, entry: path.join(skill, entryName) };
}

// Finish an ordinary editor save after the real reader has closed. No timers, inode
// comparisons or production hooks: both open counting and the edit are scoped to this path.
async function afterEntryRead<T>(
  t: TestContext,
  entry: string,
  edit: () => Promise<void>,
  run: () => Promise<T>,
) {
  const open = fs.open;
  let opens = 0;
  const spy = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const flags = args[1];
    if (
      args[0] === entry &&
      (flags === 'r' ||
        flags === undefined ||
        (typeof flags === 'number' && !(flags & (constants.O_WRONLY | constants.O_RDWR))))
    ) {
      if (++opens === 1) {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          handle.close = close;
          await close();
          await edit();
        };
      }
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    return { value: await run(), opens };
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
}

test('a skill entry supplies its declaration, stored bytes and digest from one read per build', async (t) => {
  const f = await fixture(t);
  const a = edition('note', 'Edition A'),
    b = edition('revised-note', 'Edition B');
  const nested = Buffer.from([0, 13, 10, 255, 65]);
  await fs.writeFile(f.entry, a);
  await fs.mkdir(path.join(f.skill, 'refs'));
  await fs.writeFile(path.join(f.skill, 'refs', entryName), nested);
  const other = path.join(f.dir, 'other'),
    otherEntry = edition('other', 'Independent');
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, entryName), otherEntry);
  const build = () => buildBundle(f.definition, [f.skill, other]);
  const before = await build();
  const observed = await afterEntryRead(t, f.entry, () => fs.writeFile(f.entry, b), build);
  const bundle = observed.value;
  const stored = (p: string) => bundle.files.find((file) => file.path === p);
  assert.deepEqual(bundle.agent.skills[0], {
    name: 'note',
    description: 'Edition A',
    path: 'skills/note/SKILL.md',
  });
  assert.deepEqual(stored('skills/note/SKILL.md'), {
    path: 'skills/note/SKILL.md',
    content: a.toString('base64'),
    sha256: sha(a),
  });
  assert.equal(observed.opens, 1);
  assert.equal(stored('skills/note/refs/SKILL.md')?.content, nested.toString('base64'));
  assert.equal(stored('skills/other/SKILL.md')?.content, otherEntry.toString('base64'));
  assert.equal(bundle.digest, before.digest);
  const after = await build();
  assert.equal(after.agent.skills[0]?.description, 'Edition B');
  assert.equal(
    after.files.find((file) => file.path === 'skills/revised-note/SKILL.md')?.sha256,
    sha(b),
  );
  assert.notEqual(after.digest, bundle.digest);
});

for (const replacement of ['missing', 'directory', 'link'] as const) {
  test(
    'an unrelated selected file cannot satisfy a ' + replacement + ' imported entry',
    async (t) => {
      const f = await fixture(t),
        other = 'skills/note/SKILL.md';
      await fs.mkdir(path.dirname(path.join(f.dir, other)), { recursive: true });
      await fs.writeFile(path.join(f.dir, other), edition('note', 'From another input'));
      await fs.writeFile(f.definition, JSON.stringify({ ...agent(), files: [other] }));
      await fs.writeFile(f.entry, edition('note', 'Requested import'));
      const link = path.join(f.dir, 'prepared-link');
      if (replacement === 'link') {
        try {
          await fs.symlink(path.join(f.dir, other), link, 'file');
        } catch (e) {
          if (process.platform !== 'win32' || (e as NodeJS.ErrnoException).code !== 'EPERM')
            throw e;
          t.skip('Windows account cannot create a fixture symlink');
          return;
        }
      }
      let changed = false;
      await assert.rejects(
        afterEntryRead(
          t,
          f.entry,
          async () => {
            await fs.unlink(f.entry);
            if (replacement === 'directory') await fs.mkdir(f.entry);
            if (replacement === 'link') await fs.rename(link, f.entry);
            changed = true;
          },
          () => buildBundle(f.definition, [f.skill]),
        ),
        { code: replacement === 'missing' ? 'missing_skill' : 'unsafe_bundle' },
      );
      assert.equal(changed, true);
    },
  );
}

test('invalid imported frontmatter reports a skill error without printing the source', async (t) => {
  const f = await fixture(t);
  for (const frontmatter of ['null', '[]', 'name: note\ndescription: [fixture-only-line']) {
    await fs.writeFile(f.entry, '---\n' + frontmatter + '\n---\n');
    await assert.rejects(
      buildBundle(f.definition, [f.skill]),
      (e: NodeJS.ErrnoException) =>
        e.code === 'invalid_skill' && !e.message.includes('fixture-only-line'),
    );
  }
});

test('the root entry keeps its exact byte limit without applying it to nested assets', async (t) => {
  const f = await fixture(t),
    root = Buffer.alloc(200_000, 65),
    nested = Buffer.alloc(200_001, 66);
  edition('note', 'At the limit').copy(root);
  await fs.writeFile(f.entry, root);
  await fs.mkdir(path.join(f.skill, 'refs'));
  await fs.writeFile(path.join(f.skill, 'refs', entryName), nested);
  const bundle = await buildBundle(f.definition, [f.skill]);
  assert.equal(
    bundle.files.find((item) => item.path === 'skills/note/SKILL.md')?.sha256,
    sha(root),
  );
  assert.equal(
    bundle.files.find((item) => item.path === 'skills/note/refs/SKILL.md')?.sha256,
    sha(nested),
  );
  await fs.appendFile(f.entry, '!');
  await assert.rejects(buildBundle(f.definition, [f.skill]), { code: 'invalid_file', status: 413 });
});
