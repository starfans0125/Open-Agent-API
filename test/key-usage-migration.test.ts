import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { StatementSync } from 'node:sqlite';
import test from 'node:test';
import { KeyUsage } from '../src/gateway/key-usage.js';
import { withSavepoint } from '../src/store/savepoint.js';
import { Store } from '../src/store/store.js';

const key = 'legacy-fixture-key';
const oldTotals = { usedTokens: 33, usedRuns: 2, activeRuns: 0 };
const io = () =>
  Object.assign(new Error('fixture interrupted during legacy usage bootstrap'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });

type LegacyFixture = { store: Store; reopen(): Store };
async function legacyCatalog(check: (fixture: LegacyFixture) => void) {
  const dir = await mkdtemp(path.join(tmpdir(), 'oaa-legacy-usage-'));
  let store: Store | undefined;
  try {
    store = new Store(dir);
    const db = store.db;
    db.exec(`CREATE TABLE api_key_usage(key_id TEXT PRIMARY KEY,owner TEXT NOT NULL,
      used_tokens INTEGER NOT NULL,used_runs INTEGER NOT NULL,updated_at INTEGER NOT NULL)`);
    db.prepare('INSERT INTO api_key_usage VALUES(?,?,?,?,?)').run(key, 'owner', 33, 2, 0);
    const insert = db.prepare(
      'INSERT INTO runs(id,owner,agent_id,session_id,status,payload) VALUES(?,?,?,?,?,?)',
    );
    const baseline = db.prepare(
      'INSERT INTO run_output_baselines(run_id,cursor,payload) VALUES(?,0,?)',
    );
    for (const [id, tokens, status, keyId] of [
      ['legacy-first', 15, 'interrupted', key],
      ['legacy-second', 18, 'interrupted', key],
      ['no-key', 4, 'interrupted', undefined],
      ['already-finished', 5, 'completed', key],
    ] as const) {
      insert.run(
        id,
        'owner',
        'agent/test',
        id,
        status,
        JSON.stringify({
          id,
          owner: 'owner',
          agentId: 'agent/test',
          sessionId: id,
          status,
          digest: 'fixture',
          input: 'fixture',
          metadata: {},
          fileIds: [],
          artifactIds: [],
          route: { id: 'fixture', model: 'fixture' },
          updatedAt: 0,
          usage: { total_tokens: tokens },
          checkpoint: { messages: [], keyId },
        }),
      );
      baseline.run(id, '[]');
    }
    check({
      store,
      reopen() {
        store!.close();
        return (store = new Store(dir));
      },
    });
  } finally {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const receiptTable = (store: Store) =>
  store.db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='api_key_run_tokens'")
    .get();
const receipts = (store: Store) =>
  store.db
    .prepare('SELECT run_id,key_id,tokens FROM api_key_run_tokens ORDER BY run_id')
    .all()
    .map((row) => [row.run_id, row.key_id, row.tokens]);
const seededReceipts = [
  ['legacy-first', key, 15],
  ['legacy-second', key, 18],
];

test('a failed legacy backfill rolls back its table and restarts without charging counted tokens again', async (t) => {
  await legacyCatalog(({ store, reopen }) => {
    const prepare = store.prepare.bind(store);
    const wrapped = new Set<StatementSync>();
    let attempts = 0;
    const interrupted = io();
    t.mock.method(store, 'prepare', (sql: string) => {
      const stmt = prepare(sql);
      if (
        sql.includes('INTO api_key_run_tokens(run_id,key_id,tokens) VALUES(?,?,?)') &&
        !wrapped.has(stmt)
      ) {
        wrapped.add(stmt);
        const run = stmt.run.bind(stmt);
        t.mock.method(stmt, 'run', (...args: Parameters<typeof run>) => {
          if (++attempts === 2) throw interrupted;
          return run(...args);
        });
      }
      return stmt;
    });
    assert.throws(
      () => new KeyUsage(store),
      (error) => error === interrupted,
    );
    assert.equal(attempts, 2);
    assert.equal(store.db.isTransaction, false);
    assert.equal(receiptTable(store), undefined);
    const current = reopen();
    const usage = new KeyUsage(current);
    assert.deepEqual(receipts(current), seededReceipts);
    assert.deepEqual(usage.keyUsage(key), oldTotals);
    withSavepoint(current.db, () => usage.stageFinish(key, 'owner', 'legacy-second', 21))();
    assert.deepEqual(usage.keyUsage(key), { ...oldTotals, usedTokens: 36 });
    assert.deepEqual(receipts(current), [
      ['legacy-first', key, 15],
      ['legacy-second', key, 21],
    ]);
  });
});

test('lost release acknowledgement leaves a fully seeded catalog and restart does not replay it', async (t) => {
  await legacyCatalog(({ store, reopen }) => {
    const exec = store.db.exec.bind(store.db);
    const lost = io();
    let released = false;
    t.mock.method(store.db, 'exec', (sql: string) => {
      exec(sql);
      if (sql === 'RELEASE oaa_change' && !released) {
        released = true;
        throw lost;
      }
    });
    assert.throws(
      () => new KeyUsage(store),
      (error) => error === lost,
    );
    assert.equal(released, true);
    assert.equal(store.db.isTransaction, false);
    assert.deepEqual(receipts(store), seededReceipts);
    const current = reopen();
    assert.deepEqual(new KeyUsage(current).keyUsage(key), oldTotals);
    assert.deepEqual(receipts(current), seededReceipts);
    // Once the catalog exists, older snapshots must not replace newer accounting receipts.
    current.db
      .prepare('UPDATE api_key_run_tokens SET tokens=21 WHERE run_id=?')
      .run('legacy-second');
    assert.deepEqual(new KeyUsage(current).keyUsage(key), oldTotals);
    assert.deepEqual(receipts(current), [
      ['legacy-first', key, 15],
      ['legacy-second', key, 21],
    ]);
  });
});

test('legacy seeding refuses unreadable accounting evidence but does not need the output projection', async () => {
  await legacyCatalog(({ store }) => {
    const db = store.db;
    const id = 'legacy-second';
    const saved = String(db.prepare('SELECT payload FROM runs WHERE id=?').get(id)!.payload);
    const change = db.prepare('UPDATE runs SET payload=? WHERE id=?');
    change.run('{', id);
    assert.throws(() => new KeyUsage(store), { code: 'persistence_failed' });
    assert.equal(receiptTable(store), undefined);
    assert.equal(store.db.isTransaction, false);
    change.run(saved, id);
    db.prepare('UPDATE run_output_baselines SET payload=? WHERE run_id=?').run('{', id);
    assert.deepEqual(new KeyUsage(store).keyUsage(key), oldTotals);
    assert.deepEqual(receipts(store), seededReceipts);
  });
});
