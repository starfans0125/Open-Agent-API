import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { KeySettlementRecovery } from '../src/gateway/key-settlement-recovery.js';
import { setup, waitFor } from './helpers.js';

type Fixture = Awaited<ReturnType<typeof setup>>;
const key = 'config:test';

function seed({ store }: Fixture, id: string, rowid: string, status = 'completed') {
  store
    .prepare(
      `INSERT INTO runs(id,owner,agent_id,session_id,status,payload)
    VALUES(?,'owner','fixture',?,?,'{}')`,
    )
    .run(id, id, status);
  store
    .prepare(
      `INSERT INTO run_summaries(run_id,owner,agent_id,status,ordinal,total_tokens,usage_known,payload)
    SELECT id,owner,agent_id,status,rowid,3,1,'{}' FROM runs WHERE id=?`,
    )
    .run(id);
  const admission = store.prepare(
    'INSERT INTO api_key_pending_runs(rowid,run_id,owner,key_id) VALUES(?,?,?,?)',
  );
  admission.setReadBigInts(true);
  admission.run(BigInt(rowid), id, 'owner', key);
}

function observeSettlement(s: Fixture, settle: (id: string) => void) {
  const db = s.store.db;
  db.function('observe_recovery_charge', (id) => {
    settle(String(id));
    return 1;
  });
  db.exec(`CREATE TEMP TRIGGER observe_recovery AFTER DELETE ON api_key_pending_runs
    BEGIN SELECT observe_recovery_charge(OLD.run_id); END`);
}

test('background settlement yields at its time budget and revisits newly ready work behind a fixed ceiling', async (t) => {
  const s = await setup();
  try {
    seed(s, 'early', '-9223372036854775808', 'queued');
    seed(s, 'first', '-1');
    seed(s, 'second', '10');
    seed(s, 'third', '9007199254740993');
    const charges: string[] = [];
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    observeSettlement(s, (id) => {
      charges.push(id);
      now += 3;
    });
    s.auth.accounting.recover();
    assert.deepEqual(charges, ['first', 'second']);
    assert.equal(s.store.db.isTransaction, false);
    assert.equal(s.store.db.prepare('PRAGMA busy_timeout').get()?.timeout, 5000);

    s.store.db.exec(`UPDATE runs SET status='completed' WHERE id='early';
      UPDATE run_summaries SET status='completed' WHERE run_id='early';`);
    seed(s, 'new-tail', '9007199254740994');
    assert.equal((await s.request('GET', '/health')).statusCode, 200);
    await waitFor(() => charges.length === 5, 2000);
    // With no fixed ceiling, new-tail could starve early by extending the first pass.
    assert.deepEqual(charges, ['first', 'second', 'third', 'early', 'new-tail']);
    assert.deepEqual(s.auth.keyUsage(key), { usedRuns: 0, usedTokens: 15, activeRuns: 0 });
    assert.equal(s.driver.calls, 0);
  } finally {
    await s.cleanup();
  }
});

test('background contention yields without skipping an earlier journal entry', async (t) => {
  const s = await setup();
  const writer = new DatabaseSync(path.join(s.config.dataDir, 'state.sqlite'));
  try {
    seed(s, 'first', '1');
    seed(s, 'second', '2');
    seed(s, 'third', '3');
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const charges: string[] = [];
    observeSettlement(s, (id) => charges.push(id));
    const db = s.store.db;
    db.exec('PRAGMA busy_timeout=1234');
    const busyPolicy = () => db.prepare('PRAGMA busy_timeout').get()?.timeout;
    const exec = db.exec.bind(db);
    let savepoints = 0;
    let locked = false;
    t.mock.method(db, 'exec', (sql: string) => {
      if (sql === 'SAVEPOINT oaa_change') {
        assert.equal(busyPolicy(), 0, 'the recovery transaction must not wait in SQLite');
        savepoints++;
      }
      exec(sql);
      if (sql === 'RELEASE oaa_change' && charges.length === 1 && !locked) {
        writer.exec('BEGIN IMMEDIATE');
        locked = true;
      }
    });
    s.auth.accounting.recover();
    assert.equal(savepoints, 2, 'only the first successful attempt and the first blocked attempt');
    assert.equal(db.isTransaction, false);
    assert.equal(busyPolicy(), 1234);
    assert.deepEqual(charges, ['first']);
    assert.equal((await s.request('GET', '/health')).statusCode, 200);
    writer.exec('ROLLBACK');
    // Advance the same logical clock used to schedule the writer retry.
    now = 25;
    await waitFor(() => charges.length === 3, 2000);
    assert.deepEqual(charges, ['first', 'second', 'third']);
    assert.equal(s.auth.keyUsage(key).usedTokens, 9);
  } finally {
    if (writer.isTransaction) writer.exec('ROLLBACK');
    writer.close();
    await s.cleanup();
  }
});

test('an expensive receipt queue cannot starve other readbacks or the journal', async (t) => {
  const s = await setup();
  const reads: number[] = [];
  const writes: string[] = [];
  let now = 0;
  const recovery = new KeySettlementRecovery(
    s.store,
    [0, 1, 2].map((kind) => ({
      size: () => 7,
      next: () => {
        reads.push(kind);
        now += 3;
      },
    })),
    (row) => {
      const run = String(row.run_id);
      s.store.prepare('DELETE FROM api_key_pending_runs WHERE run_id=?').run(run);
      writes.push(run);
      now += 2;
    },
  );
  try {
    seed(s, 'one', '1');
    seed(s, 'two', '2');
    t.mock.method(performance, 'now', () => now);
    recovery.recover();
    assert.deepEqual(reads, [0]);
    assert.deepEqual(writes, ['one']);
    await waitFor(() => reads.length === 21, 2000);
    assert.deepEqual(
      reads,
      Array.from({ length: 21 }, (_, i) => i % 3),
    );
    assert.deepEqual(writes, ['one', 'two']);
  } finally {
    recovery.close();
    await s.cleanup();
  }
});

test('the final journal commit can leave a readback even when there are no more rows', async (t) => {
  const s = await setup();
  try {
    seed(s, 'last-journalled', '1');
    const db = s.store.db;
    const exec = db.exec.bind(db);
    const prepare = s.store.prepare.bind(s.store);
    let lost = false;
    let readable = false;
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(db, 'exec', (sql: string) => {
      exec(sql);
      if (!lost && sql === 'RELEASE oaa_change') {
        lost = true;
        throw Object.assign(new Error('fixture lost settlement acknowledgement'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      }
    });
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (lost && !readable && sql.includes('t.settlement AS tokenReceipt'))
        throw new Error('fixture witness unavailable');
      return prepare(sql);
    });
    s.auth.accounting.recover();
    assert.ok(lost);
    assert.equal(db.prepare('SELECT count(*) AS n FROM api_key_pending_runs').get()?.n, 0);
    assert.ok(s.store.accountingReadbacks.has('last-journalled'));
    assert.equal(s.auth.keyUsage(key).usedTokens, 0);
    readable = true;
    now = 5000;
    t.mock.timers.tick(5000);
    assert.equal(s.store.accountingReadbacks.has('last-journalled'), false);
    assert.equal(s.auth.keyUsage(key).usedTokens, 3);
  } finally {
    t.mock.timers.reset();
    await s.cleanup();
  }
});
