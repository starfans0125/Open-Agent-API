import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { makeBundle } from '../src/lang/bundle.js';
import { pruneGeneration } from '../src/store/retention.js';
import { agent, setup } from './helpers.js';

const readReceipt = 'SELECT receipt FROM retention_batch_receipt WHERE slot=1';
const io = () =>
  Object.assign(new Error('fixture lost maintenance commit acknowledgement'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });

for (const kind of ['runs', 'files'] as const)
  for (const mode of ['committed', 'rollback', 'unreadable', 'different receipt'] as const)
    test(`prune ${kind} acknowledges only its own committed batch: ${mode}`, async (t) => {
      const s = await setup();
      const db = s.store.db;
      const exec = db.exec.bind(db);
      const prepare = db.prepare.bind(db);
      let deletes = 0,
        lost = false,
        summaries = 0;
      try {
        s.store.publish('owner', makeBundle(agent()));
        const older = Date.now() - 120_000;
        const ids: string[] = [];
        for (const n of [1, 2]) {
          if (kind === 'runs') {
            const reply = await s.request('POST', '/v1/responses', {
              model: 'agent/test',
              input: 'fixture ' + n,
            });
            assert.equal(reply.statusCode, 200, reply.body);
            const id = String(reply.json().id);
            db.prepare("UPDATE runs SET payload=json_set(payload,'$.updatedAt',?) WHERE id=?").run(
              older,
              id,
            );
            ids.push(id);
          } else {
            const file = await s.store.addFile('owner', `fixture-${n}.txt`, Buffer.from('fixture'));
            db.prepare("UPDATE files SET payload=json_set(payload,'$.createdAt',?) WHERE id=?").run(
              older,
              file.id,
            );
            ids.push(file.id);
          }
        }
        db.prepare('INSERT INTO retention_batch_receipt(slot,receipt) VALUES(1,?)').run(
          'previous fixture receipt',
        );
        const exists = db.prepare(`SELECT 1 FROM ${kind} WHERE id=?`);
        const events = db.prepare('SELECT count(*) AS n FROM events WHERE run_id=?');
        const expectedEvents = ids.reduce((count, id) => count + Number(events.get(id)!.n), 0);
        const overview = await s.request('GET', '/v1/overview');
        const generation = pruneGeneration.value;
        s.store.events.on('summary', () => summaries++);
        db.function('arm_prune_ack', () => ++deletes);
        db.exec(`CREATE TEMP TRIGGER arm_prune_ack AFTER DELETE ON main.${kind}
          BEGIN SELECT arm_prune_ack(); END`);
        t.mock.method(db, 'exec', (sql: string) => {
          if (!deletes || lost || sql !== 'COMMIT') return exec(sql);
          lost = true;
          if (mode !== 'rollback') exec(sql);
          if (mode === 'different receipt')
            prepare('UPDATE retention_batch_receipt SET receipt=? WHERE slot=1').run(
              'previous fixture receipt',
            );
          throw io();
        });
        t.mock.method(db, 'prepare', (sql: string) => {
          if (lost && mode === 'unreadable' && sql === readReceipt) throw io();
          return prepare(sql);
        });
        const prune = () => s.request('POST', '/v1/maintenance/prune', { older_than_ms: 60_000 });
        const result = await prune();
        assert.equal(lost, true);
        assert.equal(deletes, ids.length, 'the DELETE was not re-executed');
        assert.equal(db.isTransaction, false);
        if (mode === 'committed') {
          assert.equal(result.statusCode, 200, result.body);
          const report = result.json();
          assert.equal(report[kind], ids.length);
          assert.equal(report.events, expectedEvents);
          assert.equal(report.file_bytes, kind === 'files' ? 14 : 0);
          const retry = await prune();
          assert.equal(retry.statusCode, 200, retry.body);
          assert.equal(retry.json()[kind], 0);
          assert.equal(deletes, ids.length);
        } else if (mode === 'rollback') {
          assert.equal(result.statusCode, 500);
          assert.equal(prepare(readReceipt).get()?.receipt, 'previous fixture receipt');
        } else {
          assert.equal(result.statusCode, 409, result.body);
          assert.equal(result.json().error.code, 'effect_outcome_unknown');
          assert.equal(result.headers['x-should-retry'], 'false');
        }
        const published = kind === 'runs' && mode === 'committed';
        assert.equal(summaries, published ? 1 : 0);
        assert.equal(pruneGeneration.value, generation + (published ? 1 : 0));
        const checked = await s.request('GET', '/v1/overview', undefined, undefined, {
          'if-none-match': String(overview.headers.etag),
        });
        assert.equal(checked.statusCode, published ? 200 : 304);
        for (const id of ids) {
          assert.equal(Boolean(exists.get(id)), mode === 'rollback');
          if (kind === 'files') {
            const blob = readFile(path.join(s.store.root, 'files', id), 'utf8');
            if (mode === 'committed') await assert.rejects(blob, { code: 'ENOENT' });
            else assert.equal(await blob, 'fixture');
          }
        }
      } finally {
        await s.cleanup();
      }
    });

test('a partial file delete rolls back instead of unlinking a still-listed file', async () => {
  const s = await setup();
  try {
    const ignored = await s.store.addFile('owner', 'ignored.txt', Buffer.from('keep')),
      other = await s.store.addFile('owner', 'other.txt', Buffer.from('also keep'));
    const db = s.store.db;
    db.prepare("UPDATE files SET payload=json_set(payload,'$.createdAt',?)").run(
      Date.now() - 120_000,
    );
    db.exec(`CREATE TEMP TRIGGER ignore_fixture_file BEFORE DELETE ON files
      WHEN json_extract(OLD.payload,'$.name')='ignored.txt' BEGIN SELECT RAISE(IGNORE); END`);
    const result = await s.request('POST', '/v1/maintenance/prune', { older_than_ms: 60_000 });
    assert.equal(result.statusCode, 500);
    assert.equal(result.json().error.code, 'persistence_failed');
    assert.equal(db.prepare(readReceipt).get(), undefined);
    for (const [file, text] of [
      [ignored, 'keep'],
      [other, 'also keep'],
    ] as const) {
      assert.ok(db.prepare('SELECT 1 FROM files WHERE id=?').get(file.id));
      assert.equal(await readFile(path.join(s.store.root, 'files', file.id), 'utf8'), text);
    }
  } finally {
    await s.cleanup();
  }
});
