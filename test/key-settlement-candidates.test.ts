import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  keySettlements,
  keySettlementsForKey,
  pendingKeySettlementPage,
  pendingKeySettlementPageForKey,
} from '../src/gateway/key-settlement-candidates.js';
import { KeyUsage } from '../src/gateway/key-usage.js';
import { withSavepoint } from '../src/store/savepoint.js';
import { Store } from '../src/store/store.js';

async function fixture(check: (store: Store, reopen: () => Store) => void) {
  const dir = await mkdtemp(path.join(tmpdir(), 'oaa-terminal-key-journal-'));
  let store: Store | undefined;
  try {
    store = new Store(dir);
    check(store, () => {
      store!.close();
      return (store = new Store(dir));
    });
  } finally {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function run(store: Store, id: string, status: string) {
  store
    .prepare(
      `INSERT INTO runs(id,owner,agent_id,session_id,status,payload)
    VALUES(?,'owner','fixture',?,?,'{}')`,
    )
    .run(id, id, status);
  store
    .prepare(
      `INSERT INTO run_summaries(run_id,owner,agent_id,status,ordinal,total_tokens,usage_known,payload)
    SELECT id,owner,agent_id,status,rowid,8,1,'{}' FROM runs WHERE id=?`,
    )
    .run(id);
}

const candidates = (store: Store) =>
  store
    .prepare(pendingKeySettlementPage)
    .all('0', 64)
    .map((row) => row.run_id);

test('terminal candidates follow committed summary and journal changes in original journal order', async () => {
  await fixture((store, reopen) => {
    new KeyUsage(store);
    run(store, 'early', 'queued');
    run(store, 'late', 'completed');
    const pending = store.prepare('INSERT INTO api_key_pending_runs VALUES(?,?,?)');
    pending.run('early', 'owner', 'key-a');
    pending.run('late', 'owner', 'key-b');
    assert.deepEqual(candidates(store), ['late']);
    const status = store.prepare('UPDATE run_summaries SET status=? WHERE run_id=?');
    assert.throws(
      () =>
        withSavepoint(store.db, () => {
          status.run('cancelled', 'early');
          assert.deepEqual(candidates(store), ['early', 'late']);
          throw new Error('undo fixture');
        }),
      /undo fixture/,
    );
    assert.deepEqual(candidates(store), ['late']);

    status.run('cancelled', 'early');
    assert.deepEqual(candidates(store), ['early', 'late']);
    status.run('queued', 'early');
    assert.deepEqual(candidates(store), ['late']);
    status.run('interrupted', 'early');
    store
      .prepare('UPDATE api_key_pending_runs SET owner=? WHERE run_id=?')
      .run('wrong-owner', 'early');
    assert.deepEqual(candidates(store), ['late']);
    store
      .prepare('UPDATE api_key_pending_runs SET owner=?,key_id=? WHERE run_id=?')
      .run('owner', 'key-b', 'early');

    const restored = reopen();
    new KeyUsage(restored);
    assert.deepEqual(candidates(restored), ['early', 'late']);
    assert.deepEqual(
      restored.prepare(pendingKeySettlementPageForKey).all('owner', 'key-a', 64),
      [],
    );
    const rows = restored.prepare(pendingKeySettlementPageForKey).all('owner', 'key-b', 64);
    assert.deepEqual(
      rows.map((r) => [r.run_id, r.status, r.total_tokens]),
      [
        ['early', 'interrupted', 8],
        ['late', 'completed', 8],
      ],
    );
    assert.deepEqual(
      restored
        .prepare(pendingKeySettlementPage)
        .all(String(rows[0]!.recovery_ordinal), 64)
        .map((r) => r.run_id),
      ['late'],
    );
    restored.prepare('DELETE FROM api_key_pending_runs WHERE run_id=?').run('early');
    restored.prepare('DELETE FROM run_summaries WHERE run_id=?').run('late');
    assert.deepEqual(candidates(restored), []);
    assert.equal(
      restored.prepare('SELECT count(*) AS n FROM api_key_terminal_pending').get()?.n,
      0,
    );
  });
});

test('candidate migration and its triggers roll back together and keep legacy admissions writable', async (t) => {
  await fixture((store, reopen) => {
    store.db.exec(
      `CREATE TABLE api_key_pending_runs(run_id TEXT PRIMARY KEY,owner TEXT NOT NULL,key_id TEXT NOT NULL)`,
    );
    run(store, 'old-complete', 'completed');
    run(store, 'old-queued', 'queued');
    const pending = store.prepare('INSERT INTO api_key_pending_runs VALUES(?,?,?)');
    pending.run('old-complete', 'owner', 'legacy');
    pending.run('old-queued', 'owner', 'legacy');
    const exec = store.db.exec.bind(store.db);
    t.mock.method(store.db, 'exec', (sql: string) => {
      exec(sql);
      if (sql.startsWith('CREATE TABLE api_key_terminal_pending('))
        throw new Error('fixture migration interrupted');
    });
    assert.throws(() => new KeyUsage(store), /fixture migration interrupted/);
    assert.equal(store.db.isTransaction, false);
    assert.deepEqual(
      store.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'api_key_terminal_*'").all(),
      [],
    );
    assert.equal(store.prepare('SELECT count(*) AS n FROM api_key_pending_runs').get()?.n, 2);
    const restored = reopen();
    new KeyUsage(restored);
    assert.deepEqual(candidates(restored), ['old-complete']);
    restored.prepare('DELETE FROM api_key_pending_runs WHERE run_id=?').run('old-complete');
    restored
      .prepare('INSERT INTO api_key_pending_runs SELECT id,owner,? FROM runs WHERE id=?')
      .run('legacy', 'old-complete');
    assert.deepEqual(candidates(restored), ['old-complete']);
  });
});

test('recovery uses the sparse set for quiet sweeps and journal seeks for dense backlogs', async (t) => {
  await fixture((store) => {
    new KeyUsage(store);
    store.db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<4096)
      INSERT INTO runs(id,owner,agent_id,session_id,status,payload)
      SELECT 'live-'||i,'owner','fixture','live-'||i,'queued','{}' FROM seq;
      INSERT INTO run_summaries(run_id,owner,agent_id,status,ordinal,total_tokens,usage_known,payload)
      SELECT id,owner,agent_id,status,rowid,0,0,'{}' FROM runs;
      INSERT INTO api_key_pending_runs SELECT id,owner,'busy-key' FROM runs;`);
    assert.deepEqual(keySettlements(store, '0', 64), []);
    assert.equal(store.prepare('SELECT count(*) AS n FROM api_key_terminal_pending').get()?.n, 0);
    const whole = store.prepare('EXPLAIN QUERY PLAN ' + pendingKeySettlementPage).all('0', 64);
    assert.match(String(whole[0]?.detail), /^SCAN r\b/);
    assert.match(String(whole[1]?.detail), /^SEARCH p\b/);
    const scoped = store
      .prepare('EXPLAIN QUERY PLAN ' + pendingKeySettlementPageForKey)
      .all('owner', 'busy-key', 64);
    assert.match(String(scoped[0]?.detail), /SEARCH r USING .*api_key_terminal_pending_key/);
    run(store, 'only-terminal', 'completed');
    store
      .prepare('INSERT INTO api_key_pending_runs VALUES(?,?,?)')
      .run('only-terminal', 'owner', 'busy-key');
    assert.deepEqual(
      keySettlements(store, '0', 64).map((r) => r.run_id),
      ['only-terminal'],
    );

    store.db.exec("UPDATE run_summaries SET status='completed' WHERE ordinal<=300");
    const after = '64';
    const expected = store.prepare(pendingKeySettlementPage).all(after, 64);
    let selected = '';
    const prepare = store.prepare.bind(store);
    t.mock.method(store, 'prepare', (sql: string) => {
      if (sql.includes(' AS recovery_ordinal')) selected = sql;
      return prepare(sql);
    });
    assert.deepEqual(keySettlements(store, after, 64), expected);
    assert.match(
      String(prepare('EXPLAIN QUERY PLAN ' + selected).all(after, 64)[0]?.detail),
      /SEARCH p USING INTEGER PRIMARY KEY/,
    );
    const scopedPage = keySettlementsForKey(store, 'owner', 'busy-key', 64);
    assert.deepEqual(
      scopedPage,
      prepare(pendingKeySettlementPageForKey).all('owner', 'busy-key', 64),
    );
    assert.match(
      String(prepare('EXPLAIN QUERY PLAN ' + selected).all('owner', 'busy-key', 64)[0]?.detail),
      /SEARCH p USING .*api_key_pending_owner_key/,
    );
  });
});
