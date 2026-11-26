import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PlatformBilling } from '../src/gateway/platform-billing.js';
import { PlatformReconciliation } from '../src/gateway/platform-reconciliation.js';
import { setup, waitFor } from './helpers.js';

async function fixture(credits = 100) {
  const s = await setup(undefined, { platform: { owner: 'owner', registration: 'open' } });
  const platform = s.platform!;
  platform.close();
  const account = await platform.createAccount({
    email: 'legacy-billing@example.test',
    password: 'fixture-password',
    credits,
  });
  const db = s.store.db;
  const billing = new PlatformBilling(db, 'owner');
  const recovery = new PlatformReconciliation(s.store, billing, 'owner');
  const insert = db.prepare(`INSERT INTO platform_ledger
    (id,owner,account_id,kind,amount,balance_after,run_id,agent,tokens,status,note,payload,created_at)
    VALUES(?, 'owner',?,'run',0,0,?,'agent/test',0,'in_progress','',?,0)`);
  insert.setReadBigInts(true);
  const hold = (id: bigint, run: string, accountId = account.id) =>
    insert.run(id, accountId, run, '{"perRun":1000000,"per1kTokens":1000000}');
  const ledger = db.prepare('SELECT status,tokens,amount FROM platform_ledger WHERE run_id=?');
  const snapshot = (id: string) =>
    JSON.stringify({
      id,
      owner: 'owner',
      agentId: 'agent/test',
      status: 'completed',
      usage: { total_tokens: 15 },
    });
  const run = (id: string, payload = snapshot(id), subject = `acct:${account.id}`) =>
    db
      .prepare(
        `INSERT INTO runs(id,owner,agent_id,session_id,status,payload,subject)
      VALUES(?,'owner','agent/test',?,'completed',?,?)`,
      )
      .run(id, id, payload, subject);
  return {
    ...s,
    db,
    billing,
    recovery,
    hold,
    run,
    snapshot,
    ledger,
    account,
    platform,
    cleanup: async () => {
      recovery.close();
      await s.cleanup();
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function observe(s: Fixture, visit: (id: string) => void) {
  s.db.function('observe_legacy_settlement', (id) => {
    visit(String(id));
    return 1;
  });
  s.db.exec(`CREATE TEMP TRIGGER observe_legacy AFTER UPDATE OF status ON platform_ledger
    WHEN OLD.status='in_progress' AND NEW.status<>'in_progress'
    BEGIN SELECT observe_legacy_settlement(NEW.run_id); END`);
}

test('legacy startup seeks indexed pages in exact ledger order and yields between slices', async (t) => {
  const s = await fixture();
  try {
    const ids = ['signed-minimum', ...Array.from({ length: 129 }, (_, i) => 'legacy-' + i)];
    s.hold(-(2n ** 63n), ids[0]!);
    for (let i = 1; i < ids.length; i++) s.hold(2n ** 53n + BigInt(i), ids[i]!);
    const ceiling = s.billing.unsettledCeiling()!;
    const prepare = s.db.prepare.bind(s.db);
    let pageSql: string | undefined;
    t.mock.method(s.db, 'prepare', (sql: string) => {
      if (
        sql.startsWith('SELECT CAST(id AS TEXT) AS id,run_id,account_id,agent FROM platform_ledger')
      )
        pageSql ??= sql;
      return prepare(sql);
    });
    assert.equal(s.billing.unsettledPage(null, ceiling, 64).length, 64);
    assert.ok(pageSql);
    const plan = prepare('EXPLAIN QUERY PLAN ' + pageSql).all('owner', ceiling, 64);
    assert.match(
      String(plan[0]?.detail),
      /SEARCH platform_ledger USING INDEX platform_unsettled_runs/,
    );

    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const order: string[] = [];
    observe(s, (id) => {
      order.push(id);
      now += 3;
    });
    s.recovery.start();
    await tick();
    assert.deepEqual(order, ids.slice(0, 2));
    assert.equal(s.db.isTransaction, false);
    assert.equal((await s.request('GET', '/health')).statusCode, 200);
    await waitFor(() => order.length === ids.length, 4000);
    assert.deepEqual(order, ids);
    assert.equal(s.billing.unsettledCeiling(), null);
    assert.equal(s.platform.ledgerSum(s.account.id), 100);
  } finally {
    await s.cleanup();
  }
});

test('legacy settlement does not sleep in SQLite or skip a blocked hold', async (t) => {
  const s = await fixture();
  const writer = new DatabaseSync(path.join(s.config.dataDir, 'state.sqlite'));
  try {
    s.hold(2n, 'first');
    s.hold(3n, 'second');
    const order: string[] = [];
    observe(s, (id) => order.push(id));
    s.db.exec('PRAGMA busy_timeout=1234');
    const exec = s.db.exec.bind(s.db);
    let attempted = 0;
    t.mock.method(s.db, 'exec', (sql: string) => {
      if (sql === 'BEGIN IMMEDIATE') {
        assert.equal(s.db.prepare('PRAGMA busy_timeout').get()?.timeout, 0);
        attempted++;
      }
      return exec(sql);
    });
    writer.exec('BEGIN IMMEDIATE');
    s.recovery.start();
    await tick();
    assert.equal(attempted, 1);
    assert.equal(s.db.isTransaction, false);
    assert.equal(s.db.prepare('PRAGMA busy_timeout').get()?.timeout, 1234);
    assert.deepEqual(order, []);
    assert.equal((await s.request('GET', '/health')).statusCode, 200);
    writer.exec('ROLLBACK');
    await waitFor(() => order.length === 2, 2000);
    assert.deepEqual(order, ['first', 'second']);
  } finally {
    if (writer.isTransaction) writer.exec('ROLLBACK');
    writer.close();
    await s.cleanup();
  }
});

test('bad evidence cannot become a refund or let a later hold spend the same wallet first', async (t) => {
  const s = await fixture(1.015);
  try {
    const other = await s.platform.createAccount({
      email: 'another-billing@example.test',
      password: 'fixture-password',
      credits: 100,
    });
    s.hold(3n, 'unreadable');
    s.run('unreadable', '{');
    s.hold(4n, 'same-wallet');
    s.run('same-wallet');
    s.hold(5n, 'foreign-account');
    s.run('foreign-account', undefined, 'acct:another');
    s.hold(6n, 'without-output-view', other.id);
    s.run('without-output-view', undefined, `acct:${other.id}`);
    s.hold(7n, 'absent', other.id);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(performance, 'now', () => 0);
    s.recovery.start();
    await tick();
    assert.equal(s.ledger.get('unreadable')?.status, 'in_progress');
    assert.equal(s.ledger.get('same-wallet')?.status, 'in_progress');
    assert.equal(s.platform.account(s.account.id).balance, 1.015);
    assert.equal(s.ledger.get('foreign-account')?.status, 'in_progress');
    assert.deepEqual(
      { ...s.ledger.get('without-output-view') },
      { status: 'completed', tokens: 15, amount: -1_015_000 },
    );
    assert.equal(s.ledger.get('absent')?.status, 'interrupted');
    s.db
      .prepare('UPDATE runs SET payload=? WHERE id=?')
      .run(s.snapshot('unreadable'), 'unreadable');
    t.mock.timers.tick(5000);
    assert.deepEqual(
      { ...s.ledger.get('unreadable') },
      { status: 'completed', tokens: 15, amount: -1_015_000 },
    );
    assert.deepEqual(
      { ...s.ledger.get('same-wallet') },
      { status: 'completed', tokens: 15, amount: 0 },
    );
    assert.equal(s.ledger.get('foreign-account')?.status, 'in_progress');
    assert.equal(s.platform.account(s.account.id).balance, 0);
    assert.equal(s.platform.ledgerSum(s.account.id), 0);
    assert.equal(s.platform.ledgerSum(other.id), 98.985);
  } finally {
    s.recovery.close();
    t.mock.timers.reset();
    await s.cleanup();
  }
});

test('a suppressed ledger write rolls back the corresponding balance change', async () => {
  const s = await fixture();
  try {
    s.hold(2n, 'guarded');
    s.run('guarded');
    s.db.exec(`CREATE TEMP TRIGGER ignore_legacy_charge BEFORE UPDATE OF status ON platform_ledger
      WHEN OLD.run_id='guarded' BEGIN SELECT RAISE(IGNORE); END`);
    assert.throws(() => s.recovery.reconcile(), { code: 'persistence_failed' });
    assert.deepEqual(
      { ...s.ledger.get('guarded') },
      { status: 'in_progress', tokens: 0, amount: 0 },
    );
    assert.equal(s.platform.account(s.account.id).balance, 100);
    s.db.exec('DROP TRIGGER ignore_legacy_charge');
    assert.deepEqual(s.recovery.reconcile(), { settled: 1, interrupted: 0, pending: 0 });
    assert.equal(s.platform.account(s.account.id).balance, 98.985);
    assert.equal(s.platform.ledgerSum(s.account.id), 98.985);
  } finally {
    await s.cleanup();
  }
});

for (const mode of ['committed', 'rolled-back'] as const) {
  test(`legacy settlement reads the durable hold before retrying a lost COMMIT: ${mode}`, async (t) => {
    const s = await fixture();
    try {
      s.hold(2n, 'loss');
      s.run('loss');
      const exec = s.db.exec.bind(s.db);
      let lost = false;
      let readable = false;
      let writes = 0;
      const fault = () =>
        Object.assign(new Error('fixture cannot confirm settlement'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      observe(s, () => writes++);
      t.mock.method(s.db, 'exec', (sql: string) => {
        if (lost || sql !== 'COMMIT') return exec(sql);
        exec(mode === 'committed' ? sql : 'ROLLBACK');
        lost = true;
        throw fault();
      });
      const page = s.billing.unsettledPage.bind(s.billing);
      t.mock.method(s.billing, 'unsettledPage', (...args: Parameters<typeof page>) => {
        if (lost && !readable) throw fault();
        return page(...args);
      });
      t.mock.method(performance, 'now', () => 0);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      s.recovery.start();
      await tick();
      assert.equal(writes, 1);
      t.mock.timers.tick(5000);
      assert.equal(writes, 1, 'an unavailable read is not permission to charge again');
      readable = true;
      t.mock.timers.tick(5000);
      assert.equal(writes, mode === 'committed' ? 1 : 2);
      assert.deepEqual(
        { ...s.ledger.get('loss') },
        { status: 'completed', tokens: 15, amount: -1_015_000 },
      );
      assert.equal(s.platform.account(s.account.id).balance, 98.985);
      assert.equal(s.platform.ledgerSum(s.account.id), 98.985);
    } finally {
      s.recovery.close();
      t.mock.timers.reset();
      await s.cleanup();
    }
  });
}
