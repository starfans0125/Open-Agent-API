import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway } from '../src/gateway/server.js';
import { clipOutput } from '../src/gateway/platform-runs.js';
import { waitFor } from './helpers.js';
import { ADMIN, call, newKey, signup, withPlatform, type Setup } from './platform-http.js';

// Developer platform (0.5.0): reconciliation of unsettled run rows at startup, and usage
// statistics computed in SQL. In-process inject only.

type Row = Record<string, unknown>;
const ledgerRows = (db: Setup['store']['db']) =>
  db.prepare('SELECT * FROM platform_ledger ORDER BY id').all() as Row[];

test('reconcile: terminal runs settle, missing runs end interrupted, live runs stay; idempotent', async () => {
  await withPlatform({}, async (s) => {
    await call(
      s,
      'PUT',
      '/v1/platform/listings',
      { agent_id: 'agent/paid', price: { per_run: 1, per_1k_tokens: 0.2 } },
      ADMIN,
    );
    const dev = await signup(s, 'a@x.io');
    await call(
      s,
      'POST',
      `/v1/platform/accounts/${dev.account.id}/credit`,
      { amount: 10, note: 'seed' },
      ADMIN,
    );
    const key = (await newKey(s, dev.session)).token as string;
    const submit = async () =>
      (await s.request('POST', '/v1/responses', { model: 'agent/paid', input: 'hi' }, key)).json()
        .id as string;
    const done = await submit();
    const live = await submit();
    const db = s.store.db;
    // Undo the settlement of both runs, as if the gateway had stopped before settling them.
    for (const runId of [done, live]) {
      const row = db.prepare('SELECT * FROM platform_ledger WHERE run_id=?').get(runId)!;
      db.prepare('UPDATE platform_accounts SET balance=balance-? WHERE id=?').run(
        Number(row.amount),
        dev.account.id,
      );
      db.prepare(
        "UPDATE platform_ledger SET amount=0,tokens=0,status='in_progress' WHERE run_id=?",
      ).run(runId);
    }
    db.prepare(
      "UPDATE runs SET status='queued',payload=json_set(payload,'$.status','queued') WHERE id=?",
    ).run(live);
    db.prepare(
      `INSERT INTO platform_ledger(owner,account_id,kind,amount,balance_after,run_id,agent,tokens,status,note,payload,created_at)
       VALUES('owner',?,'run',0,0,'resp_gone','agent/paid',0,'in_progress','',?,?)`,
    ).run(dev.account.id, JSON.stringify({ perRun: 2_000_000, per1kTokens: 0 }), Date.now());
    assert.equal(s.platform!.account(dev.account.id).balance, 10);
    await s.app.close();

    const next = await createGateway(s.config, s.runtime);
    try {
      await next.app.ready();
      const platform = next.platform!;
      const byRun = (runId: string) =>
        next.store.db.prepare('SELECT * FROM platform_ledger WHERE run_id=?').get(runId)!;
      await waitFor(
        () => byRun(done).status === 'completed' && byRun('resp_gone').status === 'interrupted',
      );
      // 1 + 0.2 * 15 / 1000 = 1.003
      assert.equal(byRun(done).status, 'completed');
      assert.equal(Number(byRun(done).amount), -1_003_000);
      assert.equal(byRun(done).tokens, 15);
      assert.equal(byRun('resp_gone').status, 'interrupted');
      assert.equal(Number(byRun('resp_gone').amount), 0);
      assert.equal(byRun(live).status, 'in_progress');
      assert.equal(Number(byRun(live).amount), 0);
      assert.equal(platform.account(dev.account.id).balance, 10 - 1.003);
      assert.equal(platform.ledgerSum(dev.account.id), platform.account(dev.account.id).balance);
      const before = ledgerRows(next.store.db);
      assert.deepEqual(platform.reconcile(), { settled: 0, interrupted: 0, pending: 1 });
      assert.deepEqual(ledgerRows(next.store.db), before, 'a second pass changes nothing');
    } finally {
      await next.app.close();
    }
  });
});

test('reconcile: does nothing without unsettled rows', async () => {
  await withPlatform({}, async (s) => {
    assert.deepEqual(s.platform!.reconcile(), { settled: 0, interrupted: 0, pending: 0 });
  });
});

test('platform reconciliation cannot settle a run ahead of its key journal', async () => {
  await withPlatform({}, async (s) => {
    await call(
      s,
      'PUT',
      '/v1/platform/listings',
      { agent_id: 'agent/paid', price: { per_run: 1, per_1k_tokens: 1 } },
      ADMIN,
    );
    const dev = await signup(s);
    await call(
      s,
      'POST',
      `/v1/platform/accounts/${dev.account.id}/credit`,
      { amount: 10, note: 'fixture' },
      ADMIN,
    );
    const key = (await newKey(s, dev.session)).token as string;
    const keyId = s.auth.revalidate('Bearer ' + key).keyId!;
    const { db } = s.store;
    db.exec(`CREATE TEMP TRIGGER fail_key_settlement BEFORE DELETE ON api_key_pending_runs
      BEGIN SELECT RAISE(ABORT,'fixture cannot clear journal'); END`);
    const done = await s.request(
      'POST',
      '/v1/responses',
      { model: 'agent/paid', input: 'fixture' },
      key,
    );
    assert.equal(done.statusCode, 200, done.body);
    const runId = done.json().id as string;
    const pending = db.prepare('SELECT 1 FROM api_key_pending_runs WHERE run_id=?');
    const ledger = db.prepare('SELECT status,tokens,amount FROM platform_ledger WHERE run_id=?');
    assert.ok(pending.get(runId), 'the terminal key reservation is still held');
    const before = { status: 'in_progress', tokens: 0, amount: -1_000_000 };
    assert.deepEqual({ ...ledger.get(runId) }, before);
    assert.deepEqual(s.platform!.reconcile(), { settled: 0, interrupted: 0, pending: 1 });
    assert.deepEqual({ ...ledger.get(runId) }, before);
    assert.equal(s.auth.keyUsage(keyId).usedTokens, 0);

    db.exec('DROP TRIGGER fail_key_settlement');
    s.auth.accounting.recover();
    assert.equal(pending.get(runId), undefined);
    assert.deepEqual(
      { ...ledger.get(runId) },
      { status: 'completed', tokens: 15, amount: -1_015_000 },
    );
    assert.equal(s.auth.keyUsage(keyId).usedTokens, 15);
    assert.equal(s.platform!.account(dev.account.id as string).balance, 8.985);
    assert.equal(s.driver.calls, 1);
  });
});

for (const mode of ['commit', 'rollback', 'restart'] as const)
  test(`portal detail and billing wait for terminal readback: ${mode}`, async (t) => {
    await withPlatform({}, async (s) => {
      const rollback = mode === 'rollback';
      const price = { per_run: 1, per_1k_tokens: 0.2 };
      const listed = await call(
        s,
        'PUT',
        '/v1/platform/listings',
        { agent_id: 'agent/paid', price },
        ADMIN,
      );
      assert.equal(listed.statusCode, 200, listed.body);
      const dev = await signup(s);
      const outsider = await signup(s, 'outsider@x.io');
      const accountId = dev.account.id as string;
      const credited = await call(
        s,
        'POST',
        `/v1/platform/accounts/${accountId}/credit`,
        { amount: 10, note: 'seed' },
        ADMIN,
      );
      assert.equal(credited.statusCode, 200, credited.body);
      const key = (await newKey(s, dev.session)).token as string;
      const keyId = s.auth.authenticate('Bearer ' + key).keyId!;
      const platform = s.platform!;
      const db = s.store.db;
      const exec = db.exec.bind(db);
      const prepare = s.store.prepare.bind(s.store);
      let armed = false,
        lost = false,
        readable = false;
      const io = () =>
        Object.assign(new Error('fixture: terminal acknowledgement or readback unavailable'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      db.function('mark_paid_completion', () => {
        if (!lost) armed = true;
        return 1;
      });
      db.exec(`CREATE TEMP TRIGGER paid_completion AFTER INSERT ON events
        WHEN NEW.type='response.completed' BEGIN SELECT mark_paid_completion(); END`);
      t.mock.method(db, 'exec', (sql: string) => {
        if (sql !== 'COMMIT' || !armed) return exec(sql);
        armed = false;
        lost = true;
        exec(rollback ? 'ROLLBACK' : sql);
        throw io();
      });
      t.mock.method(s.store, 'prepare', (sql: string) => {
        if (lost && !readable && sql.startsWith('SELECT 1 AS terminal_confirmed')) throw io();
        return prepare(sql);
      });
      try {
        const response = await s.request(
          'POST',
          '/v1/responses',
          { model: 'agent/paid', input: 'paid completion fixture' },
          key,
        );
        assert.ok(lost);
        assert.equal(response.statusCode, 409, response.body);
        const id = response.json().error.run_id as string;
        assert.equal(s.store.terminalPublications.issue(id)?.boundary, 'terminal');
        assert.equal(s.store.run(id).status, rollback ? 'in_progress' : 'completed');
        const route = '/v1/portal/runs/' + id;
        const foreign = await call(s, 'GET', route, undefined, outsider.session);
        assert.equal(foreign.statusCode, 404, foreign.body);
        const held = db
          .prepare('SELECT status,amount,tokens FROM platform_ledger WHERE run_id=?')
          .get(id)!;
        assert.deepEqual({ ...held }, { status: 'in_progress', amount: -1_000_000, tokens: 0 });
        const detail = await call(s, 'GET', route, undefined, dev.session);
        const reconciliation = platform.reconcile();
        assert.deepEqual(
          {
            status: detail.statusCode,
            completedAt: detail.json().completed_at ?? null,
            reconciliation,
            balance: platform.account(accountId).balance,
          },
          {
            status: 409,
            completedAt: null,
            reconciliation: { settled: 0, interrupted: 0, pending: 1 },
            balance: 9,
          },
        );
        assert.equal(detail.json().error.code, 'effect_outcome_unknown');
        assert.equal(detail.json().error.run_id, id);
        assert.equal(detail.headers['x-should-retry'], 'false');
        if (!rollback)
          await assert.rejects(
            s.auth.resetQuota(s.auth.revalidate('Bearer ' + ADMIN), keyId, undefined, () => {}),
            { code: 'effect_outcome_unknown' },
          );
        s.auth.accounting.recover();
        assert.deepEqual(s.auth.keyUsage(keyId), { usedRuns: 1, usedTokens: 0, activeRuns: 1 });
        assert.equal(platform.account(accountId).balance, 9);
        assert.deepEqual(
          db.prepare('SELECT status,amount,tokens FROM platform_ledger WHERE run_id=?').get(id),
          held,
        );
        const checkSettlement = async (gateway: Awaited<ReturnType<typeof createGateway>>) => {
          const billing = gateway.platform!;
          const ledger = gateway.store.db.prepare(
            'SELECT status,amount,tokens FROM platform_ledger WHERE run_id=?',
          );
          await waitFor(() => ledger.get(id)?.status === 'completed');
          assert.deepEqual(
            { ...ledger.get(id) },
            { status: 'completed', amount: -1_003_000, tokens: 15 },
          );
          const confirmed = await gateway.app.inject({
            method: 'GET',
            url: route,
            headers: { authorization: 'Bearer ' + dev.session },
          });
          assert.equal(confirmed.statusCode, 200, confirmed.body);
          assert.equal(confirmed.json().status, 'completed');
          assert.equal(confirmed.json().usage.total_tokens, 15);
          assert.equal(confirmed.json().charge, 1.003);
          assert.equal(billing.account(accountId).balance, 8.997);
          assert.equal(billing.ledgerSum(accountId), 8.997);
          assert.deepEqual(billing.reconcile(), { settled: 0, interrupted: 0, pending: 0 });
          assert.deepEqual(gateway.auth.keyUsage(keyId), {
            usedRuns: 1,
            usedTokens: 15,
            activeRuns: 0,
          });
        };
        if (mode === 'restart') {
          await s.app.close();
          const next = await createGateway(s.config, s.runtime);
          try {
            await next.app.ready();
            await checkSettlement(next);
          } finally {
            await next.app.close();
          }
        } else {
          readable = true;
          await checkSettlement(s);
        }
        assert.equal(s.driver.calls, 1);
      } finally {
        readable = true;
      }
    });
  });

test('output text is clipped at 200,000 characters with an ellipsis', () => {
  assert.equal(clipOutput('abc'), 'abc');
  const exact = 'x'.repeat(200_000);
  assert.equal(clipOutput(exact), exact);
  const long = clipOutput('y'.repeat(200_001));
  assert.equal(long.length, 200_001);
  assert.ok(long.endsWith('…'));
  assert.equal(long.slice(0, 200_000), 'y'.repeat(200_000));
});

/** The 0.4.0 in-memory aggregation, kept here as the reference the SQL must match. */
function reference(rows: Row[], days: number, now: number, accountId?: string) {
  const DAY = 86_400_000;
  const utc = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const since = Date.parse(`${utc(now)}T00:00:00.000Z`) - (days - 1) * DAY;
  const picked = rows.filter(
    (r) =>
      r.kind === 'run' &&
      Number(r.created_at) >= since &&
      (accountId === undefined || r.account_id === accountId),
  );
  type B = { runs: number; tokens: number; spent: number };
  const empty = (): B => ({ runs: 0, tokens: 0, spent: 0 });
  const totals = empty();
  const daily = new Map<string, B>();
  for (let i = 0; i < days; i++) daily.set(utc(since + i * DAY), empty());
  const byAgent = new Map<string, B>();
  const byAccount = new Map<string, B>();
  const add = (b: B, t: number, sp: number) => {
    b.runs++;
    b.tokens += t;
    b.spent += sp;
  };
  for (const r of picked) {
    const t = Number(r.tokens);
    const sp = Math.max(0, -Number(r.amount));
    add(totals, t, sp);
    const d = daily.get(utc(Number(r.created_at)));
    if (d) add(d, t, sp);
    for (const [map, k] of [
      [byAgent, String(r.agent)],
      [byAccount, String(r.account_id)],
    ] as const) {
      const b = map.get(k) ?? empty();
      map.set(k, b);
      add(b, t, sp);
    }
  }
  const sorted = (m: Map<string, B>) =>
    [...m].sort((a, b) => b[1].spent - a[1].spent || b[1].runs - a[1].runs);
  const p = (b: B) => ({ ...b, spent: b.spent / 1e6 });
  return {
    totals: p(totals),
    daily: [...daily].map(([date, b]) => ({ date, ...p(b) })),
    byAgent: sorted(byAgent).map(([agent, b]) => ({ agent, ...p(b) })),
    byAccount: sorted(byAccount).map(([accountId, b]) => ({ accountId, ...p(b) })),
  };
}

test('usage: SQL aggregation matches the in-memory reference on the same data', async () => {
  await withPlatform({}, async (s) => {
    const db = s.store.db;
    const now = Date.now();
    const DAY = 86_400_000;
    const insertAccount = db.prepare(
      "INSERT INTO platform_accounts(id,owner,email,balance,payload) VALUES(?,'owner',?,?,?)",
    );
    const insertRow = db.prepare(
      `INSERT INTO platform_ledger(owner,account_id,kind,amount,balance_after,run_id,agent,tokens,status,note,payload,created_at)
       VALUES('owner',?,?,?,0,?,?,?,?,'','{}',?)`,
    );
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed % n;
    };
    for (let a = 0; a < 60; a++) {
      const id = `acct_${String(a).padStart(3, '0')}`;
      const payload = {
        name: id,
        status: a % 7 === 0 ? 'disabled' : 'active',
        createdAt: now,
        lastActiveAt: null,
        passwordHash: 'x',
      };
      insertAccount.run(id, `${id}@x.io`, rand(5_000_000), JSON.stringify(payload));
      const runs = 1 + rand(4);
      for (let r = 0; r < runs; r++) {
        // Some rows fall outside the 30-day window; some are equal-spend ties.
        const age = rand(40) * DAY + rand(DAY);
        const amount = rand(3) === 0 ? 0 : -(1 + rand(4)) * 250_000;
        insertRow.run(
          id,
          'run',
          amount,
          `resp_${a}_${r}`,
          `agent/${['paid', 'free', 'other'][rand(3)]}`,
          rand(500),
          'completed',
          now - age,
        );
      }
      insertRow.run(id, 'grant', 1_000_000, null, null, 0, null, now);
    }
    const rows = ledgerRows(db);
    const platform = s.platform!;
    for (const days of [1, 7, 30, 90]) {
      const ref = reference(rows, days, now);
      const admin = platform.adminUsage(days);
      assert.deepEqual(admin.totals, ref.totals, `totals ${days}`);
      assert.deepEqual(admin.daily, ref.daily, `daily ${days}`);
      assert.deepEqual(admin.byAgent, ref.byAgent, `byAgent ${days}`);
      const top = ref.byAccount.slice(0, 50);
      assert.deepEqual(
        admin.byAccount.map(({ email, ...rest }) => {
          assert.equal(email, `${rest.accountId}@x.io`);
          return rest;
        }),
        top,
        `byAccount ${days}`,
      );
      assert.ok(admin.byAccount.length <= 50);
      const one = reference(rows, days, now, 'acct_005');
      const mine = platform.usage('acct_005', days);
      assert.deepEqual(
        { totals: mine.totals, daily: mine.daily, byAgent: mine.byAgent },
        { totals: one.totals, daily: one.daily, byAgent: one.byAgent },
      );
    }
    assert.equal(reference(rows, 90, now).byAccount.length, 60, 'more than 50 accounts spent');
    const accounts = db.prepare('SELECT balance,payload FROM platform_accounts').all();
    const summary = platform.summary();
    const disabled = accounts.filter((a) => String(a.payload).includes('"disabled"')).length;
    assert.deepEqual(summary.accounts, {
      total: accounts.length,
      active: accounts.length - disabled,
      disabled,
    });
    assert.equal(
      summary.balanceTotal,
      accounts.reduce((sum, a) => sum + Number(a.balance), 0) / 1e6,
    );
    assert.equal(platform.adminUsage(30).balance, summary.balanceTotal);
  });
});
