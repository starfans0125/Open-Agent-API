import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup, token } from './helpers.js';

type Fixture = Awaited<ReturnType<typeof setup>>;
const prior = { maxRuns: 500 };
const next = { maxRuns: 20 };
const admin = (s: Fixture) => s.auth.revalidate('Bearer ' + token);
const keyUrl = (id: string) => `/v1/keys/${id}/quota`;
const execute = (s: Fixture, who?: string) =>
  s.request('POST', '/v1/responses', { model: 'agent/test', input: 'fixture' }, who);

function key(s: Fixture, scopes: ('admin' | 'read' | 'invoke')[] = ['read', 'invoke']) {
  const issued = s.auth.create(admin(s), 'quota fixture', ['*'], scopes, prior);
  return { id: String(issued.id), token: String(issued.token) };
}

function seed(s: Fixture, keyId: string, n: number) {
  const db = s.store.db;
  db.prepare(
    `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?)
    INSERT INTO runs(id,owner,agent_id,session_id,status,payload)
    SELECT 'settle-'||i,'owner','agent/test','settle-'||i,'completed','{}' FROM seq`,
  ).run(n);
  db.exec(`INSERT INTO run_summaries(run_id,owner,agent_id,status,ordinal,total_tokens,usage_known,payload)
    SELECT id,owner,agent_id,status,rowid,3,1,'{}' FROM runs WHERE id GLOB 'settle-*'`);
  db.prepare(
    `INSERT INTO api_key_pending_runs SELECT id,owner,? FROM runs WHERE id GLOB 'settle-*'`,
  ).run(keyId);
  db.prepare('INSERT INTO api_key_usage VALUES(?,?,?,?,?)').run(keyId, 'owner', 7, n, 0);
}

function firstSettlement(s: Fixture, keyId: string) {
  const { promise, resolve } = Promise.withResolvers<void>();
  s.store.db.function('fixture_first_settle', () => {
    resolve();
    return 1;
  });
  assert.match(keyId, /^key_[a-f0-9]+$/);
  s.store.db.exec(`CREATE TEMP TRIGGER observe_reset_settlement AFTER DELETE ON api_key_pending_runs
    WHEN OLD.key_id='${keyId}' BEGIN SELECT fixture_first_settle(); END`);
  return promise;
}

test('quota reset yields between committed slices, fences its key, and keeps the final cutoff', async () => {
  const s = await setup();
  try {
    s.store.publish('owner', makeBundle(agent()));
    const target = key(s);
    const accepted = await execute(s);
    assert.equal(accepted.statusCode, 200, accepted.body);
    const template = s.store.run(accepted.json().id);
    seed(s, target.id, 160);
    const active = ['before-reset', 'after-reset'].map((id) => {
      const run = {
        ...template,
        id,
        sessionId: id,
        status: 'in_progress' as const,
        checkpoint: { ...template.checkpoint, keyId: target.id },
      };
      s.store.createRun(run);
      s.auth.beginKeyRun(target.id, 'owner', id);
      return run;
    });
    const finish = (run: (typeof active)[number]) =>
      s.store.checkpointTerminal({ ...run, status: 'completed' }, [], () => ({
        type: 'response.completed',
        data: {},
      }));
    const first = firstSettlement(s, target.id);
    const response = s.request('POST', keyUrl(target.id), { quota: next, reset_usage: true });
    const event = await Promise.race([first.then(() => 'slice'), response.then((r) => r.body)]);
    assert.equal(event, 'slice');
    const db = s.store.db;
    assert.equal(db.isTransaction, false, 'the reset must not hold a transaction across the yield');
    assert.equal(db.prepare('PRAGMA busy_timeout').get()?.timeout, 5000);
    const pending = db.prepare('SELECT count(*) AS n FROM api_key_terminal_pending WHERE key_id=?');
    const count = Number(pending.get(target.id)?.n);
    assert.ok(count >= 144 && count < 160, `unexpected slice progress: ${count}`);
    assert.deepEqual(s.auth.revalidate('Bearer ' + target.token).quota, prior);
    assert.throws(() => s.auth.updateQuota(admin(s), target.id, { maxRuns: 1 }), {
      code: 'key_quota_busy',
    });
    assert.throws(() => s.auth.accounting.stageRejoin(target.id, active[0]!.id), {
      code: 'key_quota_busy',
    });
    assert.throws(() => s.auth.checkQuotaForRun(s.auth.revalidate('Bearer ' + target.token)), {
      code: 'key_quota_busy',
    });
    assert.doesNotThrow(() => s.auth.checkQuotaForRun(admin(s)));
    finish(active[0]!);
    const health = await s.request('GET', '/health');
    assert.equal(health.statusCode, 200, health.body);
    const done = await response;
    assert.equal(done.statusCode, 200, done.body);
    assert.deepEqual(done.json(), {
      id: target.id,
      quota: next,
      usage: { usedRuns: 0, usedTokens: 0, activeRuns: 1 },
    });
    assert.equal(pending.get(target.id)?.n, 0);
    assert.ok(
      db.prepare('SELECT tokens FROM api_key_run_tokens WHERE run_id=?').get(active[0]!.id),
    );
    finish(active[1]!);
    s.auth.accounting.recover();
    assert.deepEqual(s.auth.keyUsage(target.id), { usedRuns: 0, usedTokens: 15, activeRuns: 0 });
    assert.deepEqual(s.auth.revalidate('Bearer ' + target.token).quota, next);
    assert.equal(s.driver.calls, 1, 'settling old work did not run it again');
  } finally {
    await s.cleanup();
  }
});

test('revoking the requesting administrator between slices prevents the reset but keeps settled usage', async () => {
  const s = await setup();
  try {
    const target = key(s);
    const actor = key(s, ['admin']);
    seed(s, target.id, 80);
    const first = firstSettlement(s, target.id);
    const response = s.request(
      'POST',
      keyUrl(target.id),
      { quota: next, reset_usage: true },
      actor.token,
    );
    assert.equal(
      await Promise.race([first.then(() => 'slice'), response.then((r) => r.body)]),
      'slice',
    );
    s.auth.revoke(admin(s), actor.id);
    const denied = await response;
    assert.equal(denied.statusCode, 401, denied.body);
    const usage = s.auth.keyUsage(target.id);
    assert.equal(usage.usedRuns, 80);
    assert.ok(usage.usedTokens > 7 && usage.usedTokens < 247);
    assert.deepEqual(s.auth.revalidate('Bearer ' + target.token).quota, prior);
    assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM api_key_quota_resets').get()?.n, 0);
    const retried = await s.request('POST', keyUrl(target.id), { quota: next, reset_usage: true });
    assert.equal(retried.statusCode, 200, retried.body);
  } finally {
    await s.cleanup();
  }
});

test('a busy writer rejects quota reset without the normal synchronous SQLite wait', async (t) => {
  const s = await setup();
  const writer = new DatabaseSync(path.join(s.config.dataDir, 'state.sqlite'));
  try {
    const target = key(s);
    const db = s.store.db;
    const exec = db.exec.bind(db);
    db.exec('PRAGMA busy_timeout=1200');
    const timeout = () => db.prepare('PRAGMA busy_timeout').get()?.timeout;
    let attempted = false;
    t.mock.method(db, 'exec', (sql: string) => {
      if (sql === 'BEGIN IMMEDIATE') {
        assert.equal(timeout(), 0);
        attempted = true;
      }
      return exec(sql);
    });
    writer.exec('BEGIN IMMEDIATE');
    const rejected = await s.request('POST', keyUrl(target.id), { quota: next, reset_usage: true });
    assert.ok(attempted);
    assert.equal(rejected.statusCode, 503, rejected.body);
    assert.equal(rejected.json().error.code, 'key_quota_busy');
    assert.equal(rejected.headers['retry-after'], '1');
    assert.equal(timeout(), 1200);
    assert.equal(db.isTransaction, false);
    assert.deepEqual(s.auth.revalidate('Bearer ' + target.token).quota, prior);
    writer.exec('ROLLBACK');
    assert.equal(
      (await s.request('POST', keyUrl(target.id), { quota: next, reset_usage: true })).statusCode,
      200,
    );
  } finally {
    if (writer.isTransaction) writer.exec('ROLLBACK');
    writer.close();
    await s.cleanup();
  }
});

test('an aborted quota write rolls back both the counter reset and its receipt', async () => {
  const s = await setup();
  try {
    const target = key(s);
    seed(s, target.id, 1);
    s.auth.accounting.recover();
    const oldUsage = s.auth.keyUsage(target.id);
    s.store.db.exec(
      "CREATE TEMP TRIGGER fail_quota BEFORE UPDATE ON api_keys BEGIN SELECT RAISE(ABORT,'fixture rejected quota'); END",
    );
    const rejected = await s.request('POST', keyUrl(target.id), { quota: next, reset_usage: true });
    assert.equal(rejected.statusCode, 500, rejected.body);
    assert.equal(s.store.db.isTransaction, false);
    assert.deepEqual(s.auth.keyUsage(target.id), oldUsage);
    assert.deepEqual(s.auth.revalidate('Bearer ' + target.token).quota, prior);
    assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM api_key_quota_resets').get()?.n, 0);
    s.store.db.exec('DROP TRIGGER fail_quota');
    assert.equal(
      (await s.request('POST', keyUrl(target.id), { quota: next, reset_usage: true })).statusCode,
      200,
    );
  } finally {
    await s.cleanup();
  }
});

for (const mode of ['confirmed', 'held-commit', 'held-rollback', 'revoked'] as const) {
  test(`a lost quota reset COMMIT publishes only the witnessed result: ${mode}`, async (t) => {
    const s = await setup();
    try {
      s.store.publish('owner', makeBundle(agent()));
      const target = key(s);
      const admitted = await execute(s, target.token);
      assert.equal(admitted.statusCode, 200, admitted.body);
      const previous = s.auth.keyUsage(target.id);
      const db = s.store.db;
      let armed = false;
      let lost = false;
      let readable = mode === 'confirmed';
      db.function('fixture_reset_receipt', () => {
        if (!lost) armed = true;
        return 1;
      });
      db.exec(
        'CREATE TEMP TRIGGER observe_reset_receipt AFTER INSERT ON api_key_quota_resets BEGIN SELECT fixture_reset_receipt(); END',
      );
      const exec = db.exec.bind(db);
      const prepare = s.store.prepare.bind(s.store);
      t.mock.method(db, 'exec', (sql: string) => {
        if (sql !== 'COMMIT' || !armed || lost) return exec(sql);
        exec(mode === 'held-rollback' ? 'ROLLBACK' : sql);
        lost = true;
        throw Object.assign(new Error('fixture lost reset acknowledgement'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      });
      t.mock.method(s.store, 'prepare', (sql: string) => {
        if (lost && !readable && sql.startsWith('SELECT owner,receipt FROM api_key_quota_resets'))
          throw new Error('fixture cannot read reset receipt');
        return prepare(sql);
      });
      const response = await s.request('POST', keyUrl(target.id), {
        quota: next,
        reset_usage: true,
      });
      assert.ok(lost);
      const receipt = db.prepare('SELECT receipt FROM api_key_quota_resets WHERE key_id=?');
      const persisted = receipt.get(target.id)?.receipt;
      assert.equal(typeof persisted, mode === 'held-rollback' ? 'undefined' : 'string');
      if (mode !== 'confirmed') {
        assert.equal(response.statusCode, 409, response.body);
        assert.equal(response.json().error.code, 'effect_outcome_unknown');
        assert.equal(response.headers['x-should-retry'], 'false');
        assert.deepEqual(s.auth.revalidate('Bearer ' + target.token).quota, prior);
        assert.deepEqual(s.auth.keyUsage(target.id), previous);
        const listed = s.auth.list(admin(s)).find((k) => k.id === target.id);
        assert.deepEqual(listed?.quota, prior);
        assert.deepEqual(listed?.usage, previous);
        assert.throws(() => s.auth.updateQuota(admin(s), target.id, prior), {
          code: 'effect_outcome_unknown',
        });
        assert.equal((await execute(s, target.token)).json().error.code, 'effect_outcome_unknown');
        s.auth.accounting.recover();
        assert.deepEqual(s.auth.keyUsage(target.id), previous);
        if (mode === 'revoked') s.auth.revoke(admin(s), target.id);
        readable = true;
        s.auth.accounting.recover();
      } else assert.equal(response.statusCode, 200, response.body);
      s.auth.accounting.recover();
      const rolledBack = mode === 'held-rollback';
      assert.deepEqual(
        s.auth.keyUsage(target.id),
        rolledBack ? previous : { usedRuns: 0, usedTokens: 0, activeRuns: 0 },
      );
      if (mode === 'revoked')
        assert.throws(() => s.auth.revalidate('Bearer ' + target.token), { code: 'unauthorized' });
      else
        assert.deepEqual(
          s.auth.revalidate('Bearer ' + target.token).quota,
          rolledBack ? prior : next,
        );
      assert.equal(receipt.get(target.id)?.receipt, persisted);
      assert.equal(s.driver.calls, 1, 'readback never dispatched a model');
    } finally {
      await s.cleanup();
    }
  });
}
