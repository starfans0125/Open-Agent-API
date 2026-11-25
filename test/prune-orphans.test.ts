import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { isStagingArtifact, stageArtifact } from '../src/store/large-artifacts.js';
import { prune } from '../src/store/retention.js';
import { setup, waitFor } from './helpers.js';

test('orphan sweep continues past the first directory buffer without deleting younger files', async () => {
  const s = await setup();
  try {
    const dir = path.join(s.store.root, 'files');
    await mkdir(dir, { recursive: true });
    const past = new Date(Date.now() - 120_000);
    for (let i = 0; i < 300; i++) {
      const old = path.join(dir, 'orphan-' + i);
      await writeFile(old, 'expired');
      await utimes(old, past, past);
    }
    await writeFile(path.join(dir, 'fresh'), 'keep');
    await mkdir(path.join(dir, 'subdir'));
    await prune(s.store, { olderThanMs: 60_000 });
    assert.deepEqual((await readdir(dir)).sort(), ['fresh', 'subdir']);
  } finally {
    await s.cleanup();
  }
});

test('orphan sweep rechecks file registrations and input claims made during the stat', async (t) => {
  const s = await setup();
  try {
    const db = s.store.db;
    const prepare = db.prepare.bind(db);
    const dir = path.join(s.store.root, 'files');
    const known = 'file_' + 'a'.repeat(32);
    const pending = 'file_' + 'b'.repeat(32);
    const orphan = 'file_' + 'c'.repeat(32);
    const past = new Date(Date.now() - 120_000);
    await mkdir(dir, { recursive: true });
    for (const name of [known, pending, orphan]) {
      const file = path.join(dir, name);
      await writeFile(file, name);
      await utimes(file, past, past);
    }
    const observed = new Set<string>();
    let failure: unknown;
    t.mock.method(db, 'prepare', (sql: string) => {
      const stmt = prepare(sql);
      if (sql !== 'SELECT 1 FROM files WHERE id=?') return stmt;
      const get = stmt.get.bind(stmt);
      t.mock.method(stmt, 'get', (...args: Parameters<typeof get>) => {
        const row = get(...args);
        const name = String(args[0]);
        if ((name === known || name === pending) && !observed.has(name) && !row) {
          observed.add(name);
          // The initial lookup saw no owner. The awaited stat lets this writer commit.
          queueMicrotask(() => {
            try {
              if (name === known) {
                prepare('INSERT INTO files(id,owner,subject,payload) VALUES(?,?,?,?)').run(
                  known,
                  'owner',
                  'fixture',
                  JSON.stringify({
                    id: known,
                    owner: 'owner',
                    name: 'known.txt',
                    bytes: known.length,
                    createdAt: Date.now(),
                  }),
                );
              } else {
                prepare(`INSERT INTO oaa_inline_inputs(file_id,owner,subject,digest,bytes,identity,phase)
                  VALUES(?,?,?,?,?,?,'writing')`).run(
                  pending,
                  'owner',
                  'fixture',
                  'fixture',
                  pending.length,
                  'fixture',
                );
              }
            } catch (error) {
              failure = error;
            }
          });
        }
        return row;
      });
      return stmt;
    });
    await prune(s.store, { olderThanMs: 60_000, live: true });
    assert.ifError(failure);
    assert.deepEqual([...observed].sort(), [known, pending]);
    assert.equal(await readFile(path.join(dir, known), 'utf8'), known);
    assert.equal(await readFile(path.join(dir, pending), 'utf8'), pending);
    await assert.rejects(readFile(path.join(dir, orphan)), { code: 'ENOENT' });
  } finally {
    await s.cleanup();
  }
});

test('an old-enough blob stays pinned during a real streaming artifact write', async () => {
  const s = await setup();
  const finish = Promise.withResolvers<void>();
  const dir = path.join(s.store.root, 'files');
  const source = Readable.from(
    (async function* () {
      yield Buffer.from('first');
      await finish.promise;
      yield Buffer.from('-last');
    })(),
  );
  const writing = stageArtifact(s.store, { owner: 'owner', name: 'fixture.txt', stream: source });
  void writing.catch(() => {});
  try {
    let id: string | undefined;
    await waitFor(async () => {
      id = (await readdir(dir).catch(() => []))[0];
      if (!id) return false;
      return (await readFile(path.join(dir, id), 'utf8')) === 'first';
    });
    assert.ok(id && isStagingArtifact(s.store.db, id));
    assert.equal(s.store.db.prepare('SELECT 1 FROM files WHERE id=?').get(id), undefined);
    await prune(s.store, { olderThanMs: 60_000, now: Date.now() + 120_000, live: true });
    assert.equal(await readFile(path.join(dir, id), 'utf8'), 'first');
    finish.resolve();
    const staged = await writing;
    assert.equal((await staged.commit()).id, id);
    assert.equal(await readFile(path.join(dir, id), 'utf8'), 'first-last');
  } finally {
    finish.resolve();
    await (await writing.catch(() => undefined))?.discard();
    await s.cleanup();
  }
});
