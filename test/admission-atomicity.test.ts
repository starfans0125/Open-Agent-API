import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { agent, FixtureModel, setup, token, waitFor } from './helpers.js';
import { makeBundle } from '../src/lang/bundle.js';
import { createGateway } from '../src/gateway/server.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { TaskWorkflows, workflowAllowsChildRecovery } from '../src/store/task-workflows.js';
import { prune } from '../src/store/retention.js';

const definition = {
  id: 'probe',
  name: 'Probe',
  graph: { steps: [{ id: 'only', tool: 'agent/test', arguments: { input: 'ordinary fixture' } }] },
};

test('usage reset settles outstanding terminal deltas first and does not restore old usage later', async () => {
  const s = await setup();
  try {
    s.store.publish('owner', makeBundle(agent()));
    const p = s.auth.authenticate('Bearer ' + token),
      key = p.keyId!;
    s.store.db.exec(
      "CREATE TEMP TRIGGER fail_total BEFORE UPDATE OF used_tokens ON api_key_usage BEGIN SELECT RAISE(ABORT,'fixture settlement failure'); END",
    );
    await s.request('POST', '/v1/responses', { model: 'agent/test', input: 'hello' });
    await assert.rejects(
      s.auth.resetQuota(p, key, undefined, () => {}),
      /fixture settlement failure/,
    );
    s.store.db.exec('DROP TRIGGER fail_total');
    await s.auth.resetQuota(p, key, undefined, () => {});
    s.auth.accounting.recover();
    assert.deepEqual(s.auth.keyUsage(key), { usedRuns: 0, usedTokens: 0, activeRuns: 0 });
    assert.equal(s.driver.calls, 1);
  } finally {
    await s.cleanup();
  }
});
test('failed admission commits neither the run nor key/ledger usage; retry of the same key executes exactly once', async () => {
  const s = await setup(undefined, { platform: { owner: 'owner', registration: 'open' } });
  try {
    s.store.publish('owner', makeBundle(agent()));
    const platform = s.platform!;
    platform.putListing({ agentId: 'agent/test', price: { perRun: 1 } });
    const acct = await platform.createAccount({
      email: 'fixture@example.test',
      password: 'test-password',
      credits: 10,
    });
    const key = platform.createKey(acct.id, 'test'),
      kid = s.auth.authenticate('Bearer ' + key.token).keyId!;
    let queued = 0;
    s.store.events.on('summary', (e: { status: string }) => {
      if (e.status === 'queued') queued++;
    });
    s.store.db.exec(
      "CREATE TEMP TRIGGER fail_usage BEFORE INSERT ON api_key_usage BEGIN SELECT RAISE(ABORT,'fixture write failure'); END",
    );
    const invoke = () =>
      s.request('POST', '/v1/responses', { model: 'agent/test', input: 'hello' }, key.token, {
        'idempotency-key': 'same',
      });
    assert.equal((await invoke()).statusCode, 500);
    for (const table of [
      'runs',
      'events',
      'run_output_baselines',
      'run_summaries',
      'api_key_pending_runs',
    ])
      assert.equal(s.store.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0, table);
    assert.equal(
      s.store.prepare("SELECT count(*) AS n FROM platform_ledger WHERE kind='run'").get()?.n,
      0,
    );
    assert.equal(platform.account(acct.id).balance, 10);
    assert.deepEqual(s.auth.keyUsage(kid), { usedRuns: 0, usedTokens: 0, activeRuns: 0 });
    assert.equal(queued, 0);
    assert.equal(s.driver.calls, 0);
    s.store.db.exec('DROP TRIGGER fail_usage');
    const first = (await invoke()).json(),
      duplicate = (await invoke()).json();
    assert.equal(first.status, 'completed');
    assert.equal(duplicate.id, first.id);
    assert.equal(s.driver.calls, 1);
    assert.equal(s.auth.keyUsage(kid).usedRuns, 1);
    assert.equal(platform.account(acct.id).balance, 9);
  } finally {
    await s.cleanup();
  }
});

test('online readback releases a rolled-back admission only after proving it absent', async (t) => {
  const s = await setup();
  try {
    s.store.publish('owner', makeBundle(agent()));
    const key = s.auth.authenticate('Bearer ' + token).keyId!;
    const db = s.store.db;
    const exec = db.exec.bind(db);
    const prepare = s.store.prepare.bind(s.store);
    let armed = false;
    let lost = false;
    let readable = false;
    db.function('arm_admission', () => {
      if (!lost) armed = true;
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER arm_admission AFTER INSERT ON runs
        BEGIN SELECT arm_admission(); END`);
    t.mock.method(db, 'exec', (sql: string) => {
      if (!armed || sql !== 'COMMIT') return exec(sql);
      armed = false;
      lost = true;
      exec('ROLLBACK');
      throw Object.assign(new Error('fixture missing admission acknowledgement'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 10,
      });
    });
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (!readable && sql.includes(' AS event_high_water'))
        throw new Error('fixture cannot read admission');
      return prepare(sql);
    });
    const invoke = () =>
      s.request(
        'POST',
        '/v1/responses',
        {
          model: 'agent/test',
          input: 'fixture',
        },
        token,
        { 'idempotency-key': 'rolled-back-admission' },
      );
    const first = await invoke();
    assert.equal(first.statusCode, 409, first.body);
    const id = first.json().error.run_id as string;
    assert.ok(s.store.accountingReadbacks.has(id));
    assert.equal(s.store.allRuns().length, 0);
    s.auth.accounting.recover();
    assert.ok(s.store.accountingReadbacks.has(id));
    assert.equal((await invoke()).statusCode, 409);
    assert.equal(s.driver.calls, 0);

    readable = true;
    s.auth.accounting.recover();
    assert.ok(!s.store.accountingReadbacks.has(id));
    assert.deepEqual(s.auth.keyUsage(key), { usedRuns: 0, usedTokens: 0, activeRuns: 0 });
    assert.equal(s.driver.calls, 0, 'rollback proof does not retry the request');
    const retry = await invoke();
    assert.equal(retry.statusCode, 200, retry.body);
    assert.notEqual(retry.json().id, id);
    assert.equal((await invoke()).json().id, retry.json().id);
    assert.equal(s.driver.calls, 1);
    assert.deepEqual(s.auth.keyUsage(key), { usedRuns: 1, usedTokens: 15, activeRuns: 0 });
  } finally {
    await s.cleanup();
  }
});

test('failed final accounting keeps its marker and survives a prune and restart without re-executing the model', async () => {
  const s = await setup();
  let next: Awaited<ReturnType<typeof createGateway>> | undefined;
  try {
    s.store.publish('owner', makeBundle(agent()));
    const key = s.auth.authenticate('Bearer ' + token).keyId!;
    s.store.db.exec(
      "CREATE TEMP TRIGGER fail_total BEFORE UPDATE OF used_tokens ON api_key_usage BEGIN SELECT RAISE(ABORT,'fixture settlement failure'); END",
    );
    const result = (
      await s.request('POST', '/v1/responses', { model: 'agent/test', input: 'hello' })
    ).json();
    assert.equal(result.status, 'completed');
    assert.equal(s.auth.keyUsage(key).usedTokens, 0);
    assert.equal(s.store.prepare('SELECT count(*) AS n FROM api_key_run_tokens').get()?.n, 0);
    assert.equal(s.store.prepare('SELECT count(*) AS n FROM api_key_pending_runs').get()?.n, 1);
    assert.equal((await prune(s.store, { olderThanMs: 60000, now: Date.now() + 120000 })).runs, 0);
    await s.app.close();
    const driver = new FixtureModel();
    next = await createGateway(
      s.config,
      new WorkerRuntime(s.config.localWorker!, new Map(), new Map([['fixture', driver]])),
    );
    await next.app.ready();
    next.auth.accounting.recover();
    assert.deepEqual(next.auth.keyUsage(key), { usedRuns: 1, usedTokens: 15, activeRuns: 0 });
    assert.equal(next.store.prepare('SELECT count(*) AS n FROM api_key_pending_runs').get()?.n, 0);
    assert.equal(driver.calls, 0);
  } finally {
    await next?.app.close();
    await s.cleanup();
  }
});

for (const mode of [
  'committed',
  'rolled-back',
  'unreadable',
  'delayed-rollback',
  'mismatched',
] as const)
  test(`final accounting verifies a lost savepoint receipt: ${mode}`, async (t) => {
    const s = await setup(undefined, { platform: { owner: 'owner', registration: 'open' } });
    const db = s.store.db;
    const exec = db.exec.bind(db);
    const prepare = s.store.prepare.bind(s.store);
    const rollback = mode === 'rolled-back' || mode === 'delayed-rollback';
    const held = mode === 'unreadable' || mode === 'delayed-rollback' || mode === 'mismatched';
    let armed = false,
      lost = false,
      readable = mode !== 'unreadable' && mode !== 'delayed-rollback';
    let restore: { run: string; receipt: string } | undefined;
    try {
      s.store.publish('owner', makeBundle(agent()));
      const platform = s.platform!;
      platform.putListing({ agentId: 'agent/test', price: { perRun: 1, per1kTokens: 0.2 } });
      const acct = await platform.createAccount({
        email: 'settlement@example.test',
        password: 'test-password',
        credits: 10,
      });
      const key = platform.createKey(acct.id, 'test');
      const keyId = s.auth.authenticate('Bearer ' + key.token).keyId!;
      const pending = db.prepare('SELECT 1 FROM api_key_pending_runs WHERE run_id=?');
      const ledger = db.prepare('SELECT status,tokens,amount FROM platform_ledger WHERE run_id=?');
      db.function('arm_accounting_ack', () => {
        if (!lost) armed = true;
        return 1;
      });
      db.exec(`CREATE TEMP TRIGGER arm_accounting_ack AFTER DELETE ON api_key_pending_runs
        BEGIN SELECT arm_accounting_ack(); END`);
      t.mock.method(db, 'exec', (sql: string) => {
        if (!armed || lost || sql !== 'RELEASE oaa_change') return exec(sql);
        armed = false;
        lost = true;
        exec(rollback ? 'ROLLBACK' : sql);
        if (mode === 'mismatched') {
          const row = db.prepare('SELECT run_id,settlement FROM api_key_run_tokens').get()!;
          restore = { run: String(row.run_id), receipt: String(row.settlement) };
          db.prepare('UPDATE api_key_run_tokens SET settlement=? WHERE run_id=?').run(
            'a-different-receipt',
            restore.run,
          );
        }
        throw Object.assign(new Error('fixture lost accounting RELEASE acknowledgement'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      });
      t.mock.method(s.store, 'prepare', (sql: string) => {
        if (lost && !readable && sql.includes('t.settlement AS tokenReceipt'))
          throw new Error('fixture cannot read accounting witness');
        return prepare(sql);
      });
      const invoke = () =>
        s.request('POST', '/v1/responses', { model: 'agent/test', input: 'fixture' }, key.token);
      const pruneOnline = (dry_run: boolean) =>
        s.request('POST', '/v1/maintenance/prune', { older_than_ms: 60_000, dry_run });
      const result = await invoke();
      assert.equal(result.statusCode, 200, result.body);
      const id = result.json().id as string;
      await waitFor(() => lost);
      assert.equal(s.store.run(id).status, 'completed');
      assert.equal(!!pending.get(id), rollback);
      if (mode !== 'committed')
        assert.deepEqual(s.auth.keyUsage(keyId), { usedRuns: 1, usedTokens: 0, activeRuns: 1 });
      if (rollback) {
        assert.deepEqual(
          { ...ledger.get(id) },
          { status: 'in_progress', tokens: 0, amount: -1_000_000 },
        );
      }
      if (held) {
        const denied = await invoke();
        assert.equal(denied.statusCode, 409, denied.body);
        assert.equal(denied.json().error.code, 'effect_outcome_unknown');
        assert.throws(() => s.auth.accounting.assertResettable('owner', keyId), {
          code: 'effect_outcome_unknown',
        });
        s.auth.accounting.assertResettable('second', keyId);
        assert.deepEqual(platform.reconcile(), {
          settled: 0,
          interrupted: 0,
          pending: rollback ? 1 : 0,
        });
        assert.equal(
          (await prune(s.store, { olderThanMs: 60_000, now: Date.now() + 120_000 })).runs,
          0,
        );
        if (mode === 'unreadable') {
          assert.ok(s.store.accountingReadbacks.has(id));
          assert.equal(pending.get(id), undefined);
          db.prepare("UPDATE runs SET payload=json_set(payload,'$.updatedAt',?) WHERE id=?").run(
            Date.now() - 120_000,
            id,
          );
          for (const dry of [true, false]) {
            const report = await pruneOnline(dry);
            assert.equal(report.statusCode, 200, report.body);
            assert.equal(report.json().runs, 0);
          }
          assert.ok(db.prepare('SELECT settlement FROM api_key_run_tokens WHERE run_id=?').get(id));
        }
        s.auth.accounting.recover();
        assert.equal(s.auth.keyUsage(keyId).activeRuns, 1);
      }
      readable = true;
      if (restore)
        db.prepare('UPDATE api_key_run_tokens SET settlement=? WHERE run_id=?').run(
          restore.receipt,
          restore.run,
        );
      s.auth.accounting.recover();
      s.auth.accounting.recover();
      assert.deepEqual(s.auth.keyUsage(keyId), { usedRuns: 1, usedTokens: 15, activeRuns: 0 });
      assert.deepEqual(
        { ...ledger.get(id) },
        { status: 'completed', tokens: 15, amount: -1_003_000 },
      );
      assert.equal(platform.account(acct.id).balance, 8.997);
      assert.equal(platform.ledgerSum(acct.id), 8.997);
      assert.equal(pending.get(id), undefined);
      if (mode === 'unreadable') {
        const report = await pruneOnline(true);
        assert.equal(report.statusCode, 200, report.body);
        assert.equal(report.json().runs, 1, 'a confirmed run is eligible again');
      }
      assert.equal(s.driver.calls, 1);
      assert.equal((await s.request('GET', '/health')).statusCode, 200);
    } finally {
      readable = true;
      await s.cleanup();
    }
  });

test('settlement rolls back a token row change after reading its witness', async () => {
  const s = await setup(undefined, { platform: { owner: 'owner', registration: 'open' } });
  try {
    s.store.publish('owner', makeBundle(agent()));
    const platform = s.platform!;
    platform.putListing({ agentId: 'agent/test', price: { perRun: 1, per1kTokens: 0.2 } });
    const account = await platform.createAccount({
      email: 'changed-witness@example.test',
      password: 'test-password',
      credits: 10,
    });
    const key = platform.createKey(account.id, 'test');
    const keyId = s.auth.authenticate('Bearer ' + key.token).keyId!;
    const db = s.store.db;
    let changed = false;
    db.function('changed_token_witness', () => {
      changed = true;
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER replace_token_witness AFTER UPDATE ON platform_ledger
      WHEN NEW.kind='run' AND NEW.status='completed'
      BEGIN INSERT INTO api_key_run_tokens(run_id,key_id,tokens,settlement)
        SELECT NEW.run_id,key_id,100,'different-settlement'
        FROM api_key_pending_runs WHERE run_id=NEW.run_id;
        SELECT changed_token_witness();
      END`);
    const response = await s.request(
      'POST',
      '/v1/responses',
      { model: 'agent/test', input: 'fixture' },
      key.token,
    );
    assert.equal(response.statusCode, 200, response.body);
    await waitFor(() => changed);
    const run = response.json().id as string;
    const tokens = db.prepare('SELECT tokens FROM api_key_run_tokens WHERE run_id=?');
    assert.equal(tokens.get(run), undefined);
    assert.deepEqual(s.auth.keyUsage(keyId), { usedRuns: 1, usedTokens: 0, activeRuns: 1 });
    assert.equal(platform.account(account.id).balance, 9);
    db.exec('DROP TRIGGER replace_token_witness');
    s.auth.accounting.recover();
    assert.equal(tokens.get(run)?.tokens, 15);
    assert.deepEqual(s.auth.keyUsage(keyId), { usedRuns: 1, usedTokens: 15, activeRuns: 0 });
    assert.equal(platform.account(account.id).balance, 8.997);
    assert.equal(s.driver.calls, 1);
  } finally {
    await s.cleanup();
  }
});

test('accounting recovery moves past a full page of unconfirmed checkpoints', async () => {
  const s = await setup();
  let readable = false;
  try {
    s.store.publish('owner', makeBundle(agent()));
    const key = s.auth.authenticate('Bearer ' + token).keyId!;
    const created = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'hello',
    });
    assert.equal(created.statusCode, 200, created.body);
    const original = s.store.run(created.json().id);
    assert.equal(original.status, 'completed');
    const held = Array.from({ length: 64 }, (_, index) => {
      const id = 'resp_held_settlement_' + index;
      s.store.createRun({ ...original, id });
      s.auth.accounting.begin(key, 'owner', id);
      return s.store.terminalPublications.hold(
        id,
        'terminal',
        () => (readable ? 'committed' : 'unknown'),
        () => {},
      );
    });
    const ready = 'resp_ready_settlement';
    s.store.createRun({ ...original, id: ready });
    s.auth.accounting.begin(key, 'owner', ready);
    const pending = s.store.prepare('SELECT 1 FROM api_key_pending_runs WHERE run_id=?');
    const pendingCount = s.store.prepare('SELECT count(*) AS n FROM api_key_pending_runs');
    s.auth.accounting.recover();
    await waitFor(() => !pending.get(ready), 2000);
    assert.equal(pendingCount.get()?.n, held.length);
    assert.deepEqual(s.auth.keyUsage(key), { usedRuns: 66, usedTokens: 30, activeRuns: 64 });
    readable = true;
    await waitFor(() => pendingCount.get()?.n === 0, 8000);
    assert.deepEqual(
      new Set(await Promise.all(held.map((issue) => issue.settlement))),
      new Set(['committed']),
    );
    assert.deepEqual(s.auth.keyUsage(key), { usedRuns: 66, usedTokens: 990, activeRuns: 0 });
    assert.equal(s.driver.calls, 1);
  } finally {
    readable = true;
    await s.cleanup();
  }
});

test('a failed settlement behind the current recovery cursor schedules a fresh pass', async () => {
  const s = await setup();
  try {
    s.store.publish('owner', makeBundle(agent()));
    const key = s.auth.authenticate('Bearer ' + token).keyId!;
    const created = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'fixture',
    });
    assert.equal(created.statusCode, 200, created.body);
    const source = s.store.run(created.json().id);
    const early = {
      ...source,
      id: 'resp_before_page',
      sessionId: 'before-page',
      status: 'queued' as const,
      output: [],
      usage: null,
    };
    s.store.createRun(early);
    s.auth.accounting.begin(key, 'owner', early.id);
    for (let i = 0; i < 64; i++) {
      const id = `resp_page_${i}`;
      s.store.createRun({ ...source, id });
      s.auth.accounting.begin(key, 'owner', id);
    }
    const pending = s.store.prepare('SELECT run_id FROM api_key_pending_runs ORDER BY rowid');
    s.auth.accounting.recover();
    const afterFirstSlice = pending.all().map((row) => row.run_id);
    assert.equal(afterFirstSlice[0], early.id);
    assert.ok(afterFirstSlice.length < 65, 'the first slice must advance beyond the early row');

    s.store.checkpointTerminal({ ...early, status: 'cancelled' }, [], () => ({
      type: 'response.cancelled',
      data: {},
    }));
    s.store.db.exec(`CREATE TEMP TRIGGER fail_before_page BEFORE DELETE ON api_key_pending_runs
      WHEN OLD.run_id='resp_before_page' BEGIN SELECT RAISE(ABORT,'fixture settlement failure'); END`);
    s.auth.accounting.finish(key, 'owner', early.id, 0, 'cancelled');
    s.store.db.exec('DROP TRIGGER fail_before_page');
    assert.deepEqual(
      pending.all().map((row) => row.run_id),
      afterFirstSlice,
    );
    await waitFor(() => pending.all().length === 0, 8000);
    assert.deepEqual(s.auth.keyUsage(key), { usedRuns: 66, usedTokens: 975, activeRuns: 0 });
    assert.equal(s.driver.calls, 1);
  } finally {
    await s.cleanup();
  }
});

test('an existing usage catalog gains settlement receipts without changing old counters', async () => {
  const s = await setup();
  let next: Awaited<ReturnType<typeof createGateway>> | undefined;
  try {
    s.store.publish('owner', makeBundle(agent()));
    const key = s.auth.authenticate('Bearer ' + token).keyId!;
    const body = { model: 'agent/test', input: 'migration fixture' };
    const first = await s.request('POST', '/v1/responses', body);
    assert.equal(first.statusCode, 200, first.body);
    const firstId = first.json().id as string;
    s.store.db.exec('ALTER TABLE api_key_run_tokens DROP COLUMN settlement');
    await s.app.close();
    next = await createGateway(s.config, s.runtime);
    await next.app.ready();
    const read = next.store.db.prepare(
      'SELECT tokens,settlement FROM api_key_run_tokens WHERE run_id=?',
    );
    assert.deepEqual({ ...read.get(firstId) }, { tokens: 15, settlement: null });
    assert.deepEqual(next.auth.keyUsage(key), { usedRuns: 1, usedTokens: 15, activeRuns: 0 });
    const second = await next.app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { authorization: 'Bearer ' + token },
      payload: body,
    });
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(read.get(second.json().id)?.tokens, 15);
    assert.equal(typeof read.get(second.json().id)?.settlement, 'string');
    assert.deepEqual(next.auth.keyUsage(key), { usedRuns: 2, usedTokens: 30, activeRuns: 0 });
  } finally {
    await next?.app.close();
    await s.cleanup();
  }
});

test('a workflow child linkage write error cannot dispatch a child or reserve key capacity', async () => {
  const s = await setup();
  try {
    s.store.publish('owner', makeBundle(agent()));
    assert.equal(
      (await s.request('POST', '/v1/workflows', { revision: 'new', definition })).statusCode,
      200,
    );
    s.store.db.exec(`CREATE TEMP TRIGGER fail_link BEFORE UPDATE OF payload ON workflow_executions
      WHEN json_type(NEW.payload,'$.nodes.only')='text' BEGIN SELECT RAISE(ABORT,'fixture link failed'); END`);
    const result = await s.request('POST', '/v1/workflows/probe/run', {});
    const records = new TaskWorkflows(s.store);
    await waitFor(() => records.execution('owner', result.json().id).status === 'failed');
    assert.equal(s.store.prepare('SELECT count(*) AS n FROM runs').get()?.n, 0);
    assert.equal(s.auth.keyUsage(s.auth.authenticate('Bearer ' + token).keyId).usedRuns, 0);
    assert.equal(s.driver.calls, 0);
  } finally {
    await s.cleanup();
  }
});

test('actual gateway exit at child admission leaves one linked child and restart executes it once', async () => {
  const s = await setup();
  let next: Awaited<ReturnType<typeof createGateway>> | undefined;
  try {
    s.store.publish('owner', makeBundle(agent()));
    assert.equal(
      (await s.request('POST', '/v1/workflows', { revision: 'new', definition })).statusCode,
      200,
    );
    const file = path.join(s.dir, 'config.json');
    await writeFile(file, JSON.stringify(s.config));
    await s.app.close();
    const stopped = spawnSync(
      process.execPath,
      [path.resolve('dist/test/fixtures/workflow-admission-crash.js'), file],
      { encoding: 'utf8', timeout: 15000 },
    );
    assert.equal(stopped.status, 73, stopped.stderr);
    const driver = new FixtureModel();
    next = await createGateway(
      s.config,
      new WorkerRuntime(s.config.localWorker!, new Map(), new Map([['fixture', driver]])),
    );
    const records = new TaskWorkflows(next.store),
      execution = records.executions('owner')[0]!;
    const children = next.store.allRuns(['queued']);
    assert.equal(children.length, 1);
    assert.equal(execution.nodes.only, children[0]!.id);
    assert.ok(workflowAllowsChildRecovery(next.store, children[0]!));
    await next.listen();
    await waitFor(() => records.execution('owner', execution.id).status === 'completed');
    assert.equal(driver.calls, 1);
    assert.equal(next.store.allRuns().length, 1);
    assert.equal(next.auth.keyUsage(children[0]!.checkpoint.keyId).usedRuns, 1);
  } finally {
    await next?.app.close();
    await s.cleanup();
  }
});
