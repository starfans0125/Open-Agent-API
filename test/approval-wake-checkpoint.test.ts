import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { capabilitySchema, type RunEvent } from '../src/core/contracts.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { makeBundle } from '../src/lang/bundle.js';
import { parkedDecisions } from '../src/store/parked-decisions.js';
import { agent, FixtureModel, principal, secondToken, setup, token, waitFor } from './helpers.js';

const io = () =>
  Object.assign(Error('fixture: wake acknowledgement unavailable'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });
const isWake = (e: RunEvent) => e.type === 'run.queued' && e.data.reason === 'approval_resolved';
async function fixture(t: TestContext, siblings = 1) {
  const s = await setup(
    new FixtureModel((_a, m) =>
      m.some((x) => x.role === 'tool')
        ? { text: 'done' }
        : {
            calls: Array.from({ length: siblings }, (_, i) => ({
              id: 'call' + i,
              name: 'guarded',
              arguments: { i },
            })),
          },
    ),
    { maxActiveRuns: 1, approvalTimeoutMs: 60000 },
  );
  t.after(() => s.cleanup());
  const base = await s.listen();
  const cap = capabilitySchema.parse({
    id: 'fixture/guarded',
    version: '1',
    description: 'approved local tool',
    placement: 'host-bound',
    nodeId: 'local',
    effect: 'write',
    requiresApproval: true,
    inputSchema: { type: 'object' },
  });
  let effects = 0;
  s.runtime.config.tools.push({
    reference: 'guarded',
    capability: cap,
    handler: { kind: 'read_directory', root: s.dir },
  });
  s.runtime.handlers.set('guarded', async () => ({ value: ++effects }));
  s.store.publish(
    'owner',
    makeBundle(
      agent({
        tools: [
          { name: 'guarded', capability: cap, handler: { kind: 'node', reference: 'guarded' } },
        ],
      }),
    ),
  );
  const reply = await s.request('POST', '/v1/responses', {
    model: 'agent/test',
    input: 'isolated approval wake',
    background: true,
  });
  const id = String(reply.json().id);
  await waitFor(
    () =>
      s.store.run(id).checkpoint.suspension?.kind === 'approval' &&
      s.kernel.stats().executing === 0,
  );
  const a = s.store.approvals(id);
  assert.equal(a.length, siblings);
  const observed: RunEvent[] = [];
  s.store.events.on(id, (e: RunEvent) => {
    if (isWake(e)) observed.push(e);
  });
  const key = s.auth.authenticate('Bearer ' + token).keyId!;
  return {
    s,
    id,
    base,
    a,
    observed,
    active: () => s.auth.keyUsage(key).activeRuns,
    effects: () => effects,
    approve: () => s.kernel.decide(principal, id, a[0]!.id, 'approve'),
  };
}
type F = Awaited<ReturnType<typeof fixture>>;
function intercept(t: TestContext, f: F, lose: (exec: (sql: string) => void) => void) {
  const db = f.s.store.db,
    exec = db.exec.bind(db);
  let pending = false,
    lost = false;
  db.function('watch_approval_wake', () => {
    if (!lost) pending = true;
    return 1;
  });
  db.exec(
    "CREATE TEMP TRIGGER wake_watch AFTER INSERT ON events WHEN NEW.type='run.queued' AND json_extract(NEW.payload,'$.reason')='approval_resolved' BEGIN SELECT watch_approval_wake(); END",
  );
  t.mock.method(db, 'exec', (sql: string) => {
    if (sql !== 'COMMIT' || !pending) return exec(sql);
    pending = false;
    lost = true;
    lose(exec);
    throw io();
  });
  return () => lost;
}
for (const mode of [
  'commit',
  'rollback',
  'open',
  'delayed-commit',
  'delayed-rollback',
  'cancel-commit',
  'cancel-rollback',
  'restart-commit',
  'restart-rollback',
] as const)
  test('approval wake receipt: ' + mode, async (t) => {
    const f = await fixture(t),
      { s, id } = f,
      rollback = mode.includes('rollback') || mode === 'open';
    let readable = !mode.includes('-');
    const lost = intercept(t, f, (exec) => {
      if (mode !== 'open') exec(rollback ? 'ROLLBACK' : 'COMMIT');
    });
    const prepare = s.store.prepare.bind(s.store);
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (lost() && !readable && sql.startsWith('SELECT 1 AS wake_confirmed')) throw io();
      return prepare(sql);
    });
    f.approve();
    assert.ok(lost());
    if (!readable) {
      assert.equal(f.effects(), 0);
      assert.equal(s.driver.calls, 1);
      assert.equal(f.observed.length, 0);
      assert.equal(f.active(), 1);
      const resp = await s.request('GET', '/v1/responses/' + id);
      assert.equal(resp.statusCode, 409);
      assert.equal(resp.json().error.code, 'effect_outcome_unknown');
      assert.equal(resp.json().error.run_id, id);
      assert.equal(resp.headers['x-should-retry'], 'false');
      assert.equal(
        (await s.request('GET', '/v1/runs/' + id)).json().approval_wake_confirmed,
        false,
      );
      if (mode.startsWith('cancel')) {
        assert.equal(
          (await s.request('POST', '/v1/responses/' + id + '/cancel', {}, secondToken)).statusCode,
          404,
        );
        assert.equal((await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode, 409);
      }
      if (mode.startsWith('restart')) {
        await s.kernel.close();
        assert.equal(s.store.run(id).status, rollback ? 'requires_action' : 'queued');
        await s.app.close();
        const restarted = await createGateway(
          s.config,
          new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', s.driver]])),
        );
        try {
          await restarted.listen();
          assert.equal(
            (await restarted.kernel.wait(id, false, AbortSignal.timeout(6000))).status,
            'completed',
          );
          assert.equal(restarted.store.history(id).filter(isWake).length, 1);
          assert.equal(f.effects(), 1);
          assert.equal(s.driver.calls, 2);
        } finally {
          await restarted.app.close();
        }
        return;
      }
      readable = true;
    }
    await waitFor(() => f.active() === 0);
    const cancelled = mode.startsWith('cancel'),
      history = s.store.history(id);
    assert.equal(s.store.run(id).status, cancelled ? 'cancelled' : 'completed');
    assert.equal(f.effects(), cancelled ? 0 : 1);
    assert.equal(s.driver.calls, cancelled ? 1 : 2);
    assert.equal(history.filter((e) => e.type === 'approval.resolved').length, 1);
    assert.equal(
      history.filter((e) => e.type === 'response.in_progress').length,
      cancelled ? 1 : 2,
    );
    const wakes = history.filter(isWake);
    assert.equal(wakes.length, mode === 'cancel-rollback' ? 0 : 1);
    assert.deepEqual(f.observed, wakes);
    if (wakes.length) assert.deepEqual(wakes[0]!.data, { reason: 'approval_resolved' });
  });

for (const mode of [
  'continue',
  'cancel',
  'deny',
  'deadline',
  'replaced',
  'cancel-replaced',
] as const)
  test('a separate SQLite writer delays the approval wake: ' + mode, async (t) => {
    const f = await fixture(t, mode === 'deny' ? 2 : 1),
      { s, id } = f,
      other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
    const wake = s.store.runCheckpoints.wakeRun.bind(s.store.runCheckpoints);
    let locked = false;
    t.mock.method(s.store.runCheckpoints, 'wakeRun', (...args: Parameters<typeof wake>) => {
      if (!locked) {
        locked = true;
        other.exec('BEGIN IMMEDIATE');
      }
      return wake(...args);
    });
    try {
      f.approve();
      assert.ok(locked && other.isTransaction);
      const health = await fetch(f.base + '/health', { signal: AbortSignal.timeout(1500) });
      assert.equal(health.status, 200);
      await health.text();
      assert.equal(f.effects(), 0);
      assert.equal(f.active(), 1);
      assert.equal(s.kernel.stats().executing, 0);
      const cancel = mode.startsWith('cancel') ? s.kernel.cancel(principal, id) : undefined;
      if (mode === 'deadline') {
        const nativeNow = Date.now,
          offset = s.store.run(id).checkpoint.deadlineAt! - Date.now() + 1;
        t.mock.method(Date, 'now', () => nativeNow() + offset);
        let attempted = false;
        const terminal = s.store.checkpointActions.bind(s.store);
        t.mock.method(s.store, 'checkpointActions', (...args: Parameters<typeof terminal>) => {
          attempted = true;
          return terminal(...args);
        });
        await waitFor(() => attempted);
        assert.ok(other.isTransaction);
        const stillLive = await fetch(f.base + '/health', { signal: AbortSignal.timeout(1500) });
        assert.equal(stillLive.status, 200);
        await stillLive.text();
      }
      if (mode.endsWith('replaced'))
        other
          .prepare(
            "UPDATE runs SET payload=json_set(payload,'$.metadata.new_owner_generation',1) WHERE id=?",
          )
          .run(id);
      if (mode === 'deny')
        other
          .prepare("UPDATE approvals SET payload=json_set(payload,'$.status','denied') WHERE id=?")
          .run(f.a[1]!.id);
      other.exec('COMMIT');
      if (mode.endsWith('replaced')) {
        if (cancel) await assert.rejects(cancel, { code: 'effect_outcome_unknown' });
        await assert.rejects(s.kernel.wait(id, false, AbortSignal.timeout(5000)), {
          code: 'effect_outcome_unknown',
        });
        assert.equal(s.store.run(id).metadata.new_owner_generation, 1);
        assert.equal(f.effects(), 0);
        assert.equal(f.active(), 1);
        return;
      }
      const done = cancel
        ? await cancel
        : await s.kernel.wait(id, false, AbortSignal.timeout(6000));
      assert.equal(
        done.status,
        mode === 'continue'
          ? 'completed'
          : mode === 'deadline'
            ? 'incomplete'
            : mode === 'deny'
              ? 'failed'
              : 'cancelled',
      );
      if (mode === 'deadline') assert.equal(done.error?.code, 'run_timeout');
      if (mode === 'deny') assert.equal(done.error?.code, 'permission_denied');
      assert.equal(f.effects(), mode === 'continue' ? 1 : 0);
      assert.equal(f.observed.length, mode === 'continue' ? 1 : 0);
      assert.equal(f.active(), 0);
    } finally {
      if (other.isTransaction) other.exec('ROLLBACK');
      other.close();
    }
  });

for (const mode of ['locked-start', 'start-observer'] as const)
  test('an approved sibling cannot execute past a denial: ' + mode, async (t) => {
    const f = await fixture(t, 2),
      { s, id } = f;
    const other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
    try {
      if (mode === 'locked-start') {
        const start = s.store.runCheckpoints.startRun.bind(s.store.runCheckpoints);
        t.mock.method(s.store.runCheckpoints, 'startRun', (...args: Parameters<typeof start>) => {
          other.exec('BEGIN IMMEDIATE');
          return start(...args);
        });
      } else
        s.store.events.on(id, (e: RunEvent) => {
          if (e.type === 'response.in_progress') s.kernel.decide(principal, id, f.a[1]!.id, 'deny');
        });
      f.approve();
      if (mode === 'locked-start') {
        await waitFor(() => other.isTransaction);
        other
          .prepare("UPDATE approvals SET payload=json_set(payload,'$.status','denied') WHERE id=?")
          .run(f.a[1]!.id);
        other.exec('COMMIT');
      }
      const done = await s.kernel.wait(id, false, AbortSignal.timeout(6000));
      assert.equal(done.error?.code, 'permission_denied');
      assert.equal(done.status, 'failed');
      assert.equal(f.effects(), 0);
      assert.equal(s.driver.calls, 1);
      assert.equal(f.active(), 0);
      assert.equal(
        s.store.history(id).filter((e) => e.type === 'response.in_progress').length,
        mode === 'locked-start' ? 1 : 2,
      );
    } finally {
      if (other.isTransaction) other.exec('ROLLBACK');
      other.close();
    }
  });

for (const changed of ['wake-event', 'approved-payload'] as const)
  test('reopening does not dispatch a queue with mismatched ' + changed, async (t) => {
    const f = await fixture(t),
      { id, s } = f,
      db = s.store.db;
    intercept(t, f, (exec) => {
      exec('COMMIT');
      if (changed === 'wake-event')
        db.prepare("DELETE FROM events WHERE run_id=? AND type='run.queued'").run(id);
      else
        db.prepare(
          "UPDATE approvals SET payload=json_set(payload,'$.response.changed',1) WHERE id=?",
        ).run(f.a[0]!.id);
    });
    f.approve();
    await assert.rejects(s.kernel.wait(id, false, AbortSignal.timeout(6000)), {
      code: 'effect_outcome_unknown',
    });
    assert.equal(f.observed.length, 0);
    assert.equal(f.active(), 1);
    await s.app.close();
    const reopened = await createGateway(
      s.config,
      new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', s.driver]])),
    );
    try {
      await reopened.listen();
      await assert.rejects(reopened.kernel.wait(id, false, AbortSignal.timeout(6000)), {
        code: 'effect_outcome_unknown',
      });
      assert.equal(reopened.store.run(id).status, 'queued');
      assert.equal(f.effects(), 0);
      assert.equal(s.driver.calls, 1);
    } finally {
      await reopened.app.close();
    }
  });

test('a wake observer may cancel before the original run is dispatched', async (t) => {
  const f = await fixture(t);
  let cancel: ReturnType<typeof f.s.kernel.cancel> | undefined;
  f.s.store.events.on(f.id, (e: RunEvent) => {
    if (isWake(e)) cancel = f.s.kernel.cancel(principal, f.id);
  });
  f.approve();
  assert.ok(cancel);
  assert.equal((await cancel).status, 'cancelled');
  assert.equal(f.observed.length, 1);
  assert.equal(f.effects(), 0);
  assert.equal(f.active(), 0);
});

for (const rolledBack of [false, true])
  test(
    'an uncertain cancellation holds the confirmed wake (rollback=' + rolledBack + ')',
    async (t) => {
      const f = await fixture(t),
        { s, id } = f,
        db = s.store.db,
        exec = db.exec.bind(db),
        prepare = s.store.prepare.bind(s.store);
      let armed = false,
        lost = false,
        readable = false;
      db.function('watch_wake_cancel', () => {
        if (!lost) armed = true;
        return 1;
      });
      db.exec(
        "CREATE TEMP TRIGGER wake_cancel AFTER INSERT ON events WHEN NEW.type='response.cancelled' BEGIN SELECT watch_wake_cancel(); END",
      );
      t.mock.method(db, 'exec', (sql: string) => {
        if (armed && sql === 'COMMIT') {
          armed = false;
          lost = true;
          exec(rolledBack ? 'ROLLBACK' : sql);
          throw io();
        }
        exec(sql);
      });
      t.mock.method(s.store, 'prepare', (sql: string) => {
        if (lost && !readable && sql.startsWith('SELECT 1 AS terminal_confirmed')) throw io();
        return prepare(sql);
      });
      let cancel: Promise<unknown> | undefined;
      s.store.events.on(id, (e: RunEvent) => {
        if (isWake(e))
          cancel = assert.rejects(s.kernel.cancel(principal, id), {
            code: 'effect_outcome_unknown',
          });
      });
      f.approve();
      assert.ok(cancel);
      await cancel;
      assert.ok(lost);
      assert.equal(f.active(), 1);
      assert.equal(f.effects(), 0);
      readable = true;
      await waitFor(() => f.active() === 0);
      assert.equal(s.store.run(id).status, 'cancelled');
      assert.equal(s.store.history(id).filter((e) => e.type === 'response.cancelled').length, 1);
      assert.equal(f.observed.length, 1);
      assert.equal(f.effects(), 0);
      assert.equal(s.driver.calls, 1);
    },
  );

test('a competing wake can reuse the same event ID and timestamp, but not the private receipt', async (t) => {
  const f = await fixture(t),
    { s, id } = f;
  const at = Date.now(),
    clock = t.mock.method(Date, 'now', () => at);
  const receipts: string[] = [];
  intercept(t, f, (exec) => {
    receipts.push(s.store.run(id).checkpoint.suspension!.wake!.receipt);
    exec('ROLLBACK');
    const other = s.store.parkedRun(id)!;
    const proof = s.store.runCheckpoints.wakeRun(
      other,
      parkedDecisions(s.store, other),
      new AbortController().signal,
    );
    assert.ok(typeof proof === 'function' && proof());
    receipts.push(other.checkpoint.suspension!.wake!.receipt);
    s.store.runCheckpoints.release(other);
  });
  f.approve();
  clock.mock.restore();
  await assert.rejects(s.kernel.wait(id, false, AbortSignal.timeout(5000)), {
    code: 'effect_outcome_unknown',
  });
  assert.equal(receipts.length, 2);
  assert.notEqual(receipts[0], receipts[1]);
  assert.equal(s.store.history(id).filter(isWake).length, 1);
  assert.equal(f.observed.length, 1);
  assert.equal(f.effects(), 0);
  assert.equal(f.active(), 1);
});
