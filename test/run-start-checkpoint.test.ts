import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { RunEvent } from '../src/core/contracts.js';
import { makeBundle } from '../src/lang/bundle.js';
import { invocationSchema } from '../src/gateway/protocol.js';
import { responseObject } from '../src/kernel/response-object.js';
import { RunCheckpoints } from '../src/store/run-checkpoints.js';
import { agent, FixtureModel, principal, setup, token, secondToken, waitFor } from './helpers.js';

const io = () =>
  Object.assign(Error('fixture: lost start acknowledgement'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });
async function fixture(t: TestContext, timed = false) {
  const s = await setup(new FixtureModel(() => ({ text: 'started exactly once' }))),
    base = await s.listen();
  t.after(() => s.cleanup());
  s.store.publish('owner', makeBundle(agent(timed ? { limits: { timeoutMs: 300 } } : {})));
  const key = s.auth.authenticate('Bearer ' + token).keyId!;
  const original = s.store.runCheckpoints.startRun.bind(s.store.runCheckpoints),
    observed: RunEvent[] = [];
  let id = '',
    signal: AbortSignal | undefined,
    dispatched = 0;
  t.mock.method(s.store.runCheckpoints, 'startRun', (...args: Parameters<typeof original>) => {
    id = args[0].id;
    signal = args[2];
    s.store.events.on(id, (e: RunEvent) => {
      if (e.type === 'response.in_progress') observed.push(e);
    });
    return original(...args);
  });
  const execute = s.runtime.execute.bind(s.runtime);
  t.mock.method(s.runtime, 'execute', (...args: Parameters<typeof execute>) => {
    dispatched++;
    return execute(...args);
  });
  const post = (stream = false) =>
    fetch(base + '/v1/responses', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'idempotency-key': 'start-fixture',
      },
      body: JSON.stringify({ model: 'agent/test', input: 'local start fixture', stream }),
      signal: AbortSignal.timeout(30_000),
    });
  return {
    s,
    base,
    post,
    key,
    observed,
    id: () => id,
    signal: () => signal,
    dispatched: () => dispatched,
  };
}

for (const mode of [
  'committed',
  'rolled-back',
  'open-rollback',
  'unreadable',
  'delayed-rollback',
  'cancel-committed',
  'cancel-rollback',
  'shutdown-committed',
  'shutdown-rollback',
] as const) {
  test('execution start COMMIT: ' + mode, async (t) => {
    const f = await fixture(t),
      { s } = f,
      db = s.store.db,
      exec = db.exec.bind(db),
      prepare = s.store.prepare.bind(s.store);
    let armed = false,
      lost = false,
      readable = ['committed', 'rolled-back', 'open-rollback'].includes(mode);
    const rolledBack = mode === 'rolled-back' || mode.endsWith('rollback');
    const attempts: string[] = [];
    db.function('watch_start', (receipt) => {
      attempts.push(String(receipt));
      if (!lost) armed = true;
      return 1;
    });
    db.exec(
      "CREATE TEMP TRIGGER watch_start AFTER INSERT ON events WHEN NEW.type='response.in_progress' BEGIN SELECT watch_start((SELECT json_extract(payload,'$.checkpoint.startReceipt') FROM runs WHERE id=NEW.run_id)); END",
    );
    t.mock.method(db, 'exec', (sql: string) => {
      if (sql === 'COMMIT' && armed) {
        armed = false;
        lost = true;
        if (mode !== 'open-rollback') exec(rolledBack ? 'ROLLBACK' : sql);
        throw io();
      }
      return exec(sql);
    });
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (lost && !readable && sql.startsWith('SELECT 1 AS start_confirmed')) throw io();
      return prepare(sql);
    });
    const r = await f.post(),
      body = await r.json(),
      id = f.id();
    assert.ok(lost && id);
    if (!readable) {
      assert.equal(r.status, 409);
      assert.equal(body.error.code, 'effect_outcome_unknown');
      assert.equal(body.error.run_id, id);
      assert.equal(r.headers.get('x-should-retry'), 'false');
      assert.equal((await s.request('GET', '/v1/runs/' + id)).json().run_start_confirmed, false);
      assert.equal((await s.request('GET', '/v1/responses/' + id)).statusCode, 409);
      const replay = await f.post();
      assert.equal(replay.status, 409);
      assert.equal((await replay.json()).error.run_id, id);
      assert.equal(f.dispatched(), 0);
      assert.equal(f.observed.length, 0);
      assert.equal(s.auth.keyUsage(f.key).activeRuns, 1);
      if (mode.startsWith('shutdown')) {
        await s.kernel.close();
        assert.equal(s.store.run(id).status, rolledBack ? 'queued' : 'in_progress');
        assert.equal(f.dispatched(), 0);
        assert.equal(s.auth.keyUsage(f.key).activeRuns, 1);
        // A new gateway uses the durable state, never the old process's pending proof.
        const dir = s.store.root;
        await s.app.close();
        const reopened = await setup(new FixtureModel(() => ({ text: 'recovered queued run' })), {
          dataDir: dir,
        });
        try {
          await reopened.listen();
          await waitFor(() => ['interrupted', 'completed'].includes(reopened.store.run(id).status));
          assert.equal(reopened.store.run(id).status, rolledBack ? 'completed' : 'interrupted');
          assert.equal(reopened.driver.calls, rolledBack ? 1 : 0);
          assert.equal(
            reopened.store.history(id).filter((e) => e.type === 'response.in_progress').length,
            1,
          );
        } finally {
          await reopened.cleanup();
        }
        return;
      }
      if (mode.startsWith('cancel')) {
        assert.equal(
          (await s.request('POST', '/v1/responses/' + id + '/cancel', {}, secondToken)).statusCode,
          404,
        );
        assert.equal(f.signal()?.aborted, false);
        assert.equal((await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode, 409);
        assert.equal(f.signal()?.aborted, true);
      }
      readable = true;
    } else {
      assert.equal(r.status, 200);
      assert.equal(body.status, 'completed');
    }
    await waitFor(() => s.auth.keyUsage(f.key).activeRuns === 0);
    const saved = s.store.run(id),
      history = s.store.history(id),
      starts = history.filter((e) => e.type === 'response.in_progress');
    const cancelled = mode.startsWith('cancel');
    assert.equal(saved.status, cancelled ? 'cancelled' : 'completed');
    assert.equal(f.dispatched(), cancelled ? 0 : 1);
    assert.equal(s.driver.calls, f.dispatched());
    assert.equal(saved.usage?.total_tokens ?? 0, cancelled ? 0 : 15);
    assert.equal(starts.length, mode === 'cancel-rollback' ? 0 : 1);
    assert.equal(new Set(attempts).size, 1);
    assert.match(attempts[0]!, /^start_[a-f0-9]{32}$/);
    assert.equal(saved.checkpoint.startReceipt, starts.length ? attempts[0] : undefined);
    assert.ok(!JSON.stringify(starts).includes(attempts[0]!));
    assert.deepEqual(f.observed, starts);
    if (starts.length) {
      const payload = starts[0]!.data.response as {
        id: string;
        status: string;
        metadata: Record<string, string>;
      };
      assert.equal(payload.id, id);
      assert.equal(payload.status, 'in_progress');
      assert.equal(payload.metadata['oaa.session_id'], saved.sessionId);
    }
    assert.equal(history.at(-1)!.type, 'response.' + saved.status);
  });
}

for (const mode of [
  'continue',
  'cancel',
  'deadline',
  'replaced',
  'cancel-replaced',
  'cancel-new-terminal',
  'shutdown',
] as const)
  test('a locked execution start: ' + mode, async (t) => {
    const f = await fixture(t, mode === 'deadline'),
      { s } = f,
      other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
    const original = s.store.runCheckpoints.startRun.bind(s.store.runCheckpoints);
    t.mock.method(s.store.runCheckpoints, 'startRun', (...args: Parameters<typeof original>) => {
      other.exec('BEGIN IMMEDIATE');
      if (mode.endsWith('replaced'))
        other
          .prepare(
            "UPDATE runs SET payload=json_set(payload,'$.metadata.new_generation','keep') WHERE id=?",
          )
          .run(args[0].id);
      if (mode === 'cancel-new-terminal')
        other
          .prepare(
            "UPDATE runs SET status='completed',payload=json_set(payload,'$.status','completed','$.metadata.new_generation','keep') WHERE id=?",
          )
          .run(args[0].id);
      return original(...args);
    });
    try {
      const posted = f.post();
      void posted.catch(() => {});
      await waitFor(() => !!f.id());
      const id = f.id();
      const health = await fetch(f.base + '/health', { signal: AbortSignal.timeout(3000) });
      assert.equal(health.status, 200);
      await health.text();
      assert.equal(s.store.run(id).status, 'queued');
      assert.equal(f.dispatched(), 0);
      assert.ok(!s.store.db.isTransaction && other.isTransaction);
      if (mode === 'shutdown') {
        await s.kernel.close();
        assert.equal(s.store.run(id).status, 'queued');
        assert.equal(s.auth.keyUsage(f.key).activeRuns, 1);
        assert.equal(f.dispatched(), 0);
        assert.equal(f.observed.length, 0);
        other.exec('ROLLBACK');
        await posted;
        return;
      }
      const cancel = mode.startsWith('cancel')
        ? s.request('POST', '/v1/responses/' + id + '/cancel')
        : undefined;
      if (cancel || mode === 'deadline') await waitFor(() => f.signal()?.aborted === true);
      const changed = mode.endsWith('replaced') || mode === 'cancel-new-terminal';
      other.exec(changed ? 'COMMIT' : 'ROLLBACK');
      const r = await posted;
      if (changed) {
        assert.equal(r.status, 409);
        assert.equal((await r.json()).error.run_id, id);
        if (cancel) assert.equal((await cancel).statusCode, 409);
        const saved = s.store.run(id);
        assert.equal(saved.status, mode === 'cancel-new-terminal' ? 'completed' : 'queued');
        assert.equal(saved.metadata.new_generation, 'keep');
        assert.equal(f.dispatched(), 0);
        assert.equal(f.observed.length, 0);
        assert.equal(s.auth.keyUsage(f.key).activeRuns, 1);
      } else {
        const expected =
          mode === 'continue' ? 'completed' : mode === 'cancel' ? 'cancelled' : 'incomplete';
        assert.equal((await r.json()).status, expected);
        if (cancel) assert.equal((await cancel).json().status, expected);
        const saved = s.store.run(id);
        assert.equal(saved.status, expected);
        if (mode === 'deadline') assert.equal(saved.error?.code, 'run_timeout');
        assert.equal(f.dispatched(), mode === 'continue' ? 1 : 0);
        assert.equal(f.observed.length, f.dispatched());
        assert.equal(s.auth.keyUsage(f.key).activeRuns, 0);
      }
    } finally {
      if (other.isTransaction) other.exec('ROLLBACK');
      other.close();
    }
  });

test('a transient admission read failure yields its slot and only retries reading the queued run', async (t) => {
  const { s } = await fixture(t);
  const submit = (input: string) =>
    s.kernel.submit(
      principal,
      invocationSchema.parse({ agent: 'agent/test', input, background: true }),
    );
  const read = s.store.queuedRun.bind(s.store);
  let slow = '',
    failures = 0,
    readable = false;
  t.mock.method(s.store, 'queuedRun', (id: string) => {
    if (id === slow && !readable) {
      failures++;
      throw io();
    }
    return read(id);
  });
  slow = submit('unreadable').id;
  const quick = submit('other').id;
  assert.equal(
    (await s.kernel.wait(quick, false, AbortSignal.timeout(10_000))).status,
    'completed',
  );
  assert.ok(failures > 0);
  assert.equal(s.store.run(slow).status, 'queued');
  assert.ok(!s.store.history(slow).some((e) => e.type === 'response.in_progress'));
  assert.equal(s.driver.calls, 1);
  readable = true;
  assert.equal((await s.kernel.wait(slow, false, AbortSignal.timeout(10_000))).status, 'completed');
  assert.equal(s.store.history(slow).filter((e) => e.type === 'response.in_progress').length, 1);
  assert.equal(s.driver.calls, 2);
});

test('admission retries the exact pinned bundle without executing a substitute', async (t) => {
  const f = await fixture(t),
    { s } = f;
  const run = s.kernel.submit(
    principal,
    invocationSchema.parse({ agent: 'agent/test', input: 'pinned', background: true }),
  );
  const bundle = s.store.bundle.bind(s.store);
  let attempts = 0;
  t.mock.method(s.store, 'bundle', (...args: Parameters<typeof bundle>) => {
    if (args[2] === run.digest && ++attempts === 1) throw io();
    return bundle(...args);
  });
  const done = await s.kernel.wait(run.id, false, AbortSignal.timeout(10_000));
  assert.equal(done.status, 'completed');
  assert.equal(f.dispatched(), 1);
  assert.equal(f.observed.length, 1);
  assert.ok(attempts >= 2);
});

test('a source whose pinned bundle no longer matches cannot dispatch or settle', async (t) => {
  const f = await fixture(t),
    { s } = f;
  const run = s.kernel.submit(
    principal,
    invocationSchema.parse({ agent: 'agent/test', input: 'no substitution', background: true }),
  );
  const bundle = s.store.bundle.bind(s.store);
  t.mock.method(s.store, 'bundle', (...args: Parameters<typeof bundle>) => ({
    ...bundle(...args),
    digest: 'other-generation',
  }));
  await assert.rejects(s.kernel.wait(run.id, false, AbortSignal.timeout(10_000)), {
    code: 'effect_outcome_unknown',
  });
  assert.equal(f.dispatched(), 0);
  assert.equal(s.store.run(run.id).status, 'queued');
  assert.ok(!s.store.history(run.id).some((e) => e.type === 'response.in_progress'));
});

test('replacing a run in its start observer stops the old execution before any handoff', async (t) => {
  const f = await fixture(t),
    { s } = f,
    start = s.store.runCheckpoints.startRun.bind(s.store.runCheckpoints);
  t.mock.method(s.store.runCheckpoints, 'startRun', (...args: Parameters<typeof start>) => {
    s.store.events.on(args[0].id, (e: RunEvent) => {
      if (e.type === 'response.in_progress')
        s.store.db
          .prepare(
            "UPDATE runs SET payload=json_set(payload,'$.metadata.after_start','newer') WHERE id=?",
          )
          .run(e.runId);
    });
    return start(...args);
  });
  const r = await f.post();
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error.run_id, f.id());
  assert.equal(s.store.run(f.id()).metadata.after_start, 'newer');
  assert.equal(s.store.run(f.id()).status, 'in_progress');
  assert.equal(f.dispatched(), 0);
  assert.equal(s.auth.keyUsage(f.key).activeRuns, 1);
});

test('a synchronous start observer can cancel and waits for the terminal result', async (t) => {
  const f = await fixture(t),
    { s } = f;
  const start = s.store.runCheckpoints.startRun.bind(s.store.runCheckpoints);
  let cancellation: ReturnType<typeof s.kernel.cancel> | undefined;
  t.mock.method(s.store.runCheckpoints, 'startRun', (...args: Parameters<typeof start>) => {
    s.store.events.on(args[0].id, (e: RunEvent) => {
      if (e.type === 'response.in_progress') cancellation = s.kernel.cancel(principal, e.runId);
    });
    return start(...args);
  });
  const r = await f.post();
  assert.equal((await r.json()).status, 'cancelled');
  assert.ok(cancellation);
  assert.equal((await cancellation).status, 'cancelled');
  assert.equal(f.dispatched(), 0);
  assert.equal(f.observed.length, 1);
});

test('a refused start transaction rolls back without a phantom start event', async (t) => {
  const f = await fixture(t);
  f.s.store.db.exec(
    "CREATE TEMP TRIGGER substitute AFTER INSERT ON events WHEN NEW.type='response.in_progress' BEGIN UPDATE events SET payload='{}' WHERE id=NEW.id; END",
  );
  const r = await f.post();
  assert.equal((await r.json()).status, 'failed');
  const saved = f.s.store.run(f.id());
  assert.equal(saved.error?.code, 'persistence_failed');
  assert.equal(f.dispatched(), 0);
  assert.equal(f.observed.length, 0);
  assert.ok(!f.s.store.history(f.id()).some((e) => e.type === 'response.in_progress'));
});

test('a separate admission reusing a rolled-back event ID in the same millisecond is not our start', async (t) => {
  const f = await fixture(t),
    { s } = f,
    db = s.store.db,
    exec = db.exec.bind(db),
    at = Date.now();
  t.mock.method(Date, 'now', () => at);
  let armed = false,
    replaced = false;
  db.function('another_start', () => {
    if (!replaced) armed = true;
    return 1;
  });
  db.exec(
    "CREATE TEMP TRIGGER another_start AFTER INSERT ON events WHEN NEW.type='response.in_progress' BEGIN SELECT another_start(); END",
  );
  t.mock.method(db, 'exec', (sql: string) => {
    if (sql !== 'COMMIT' || !armed) return exec(sql);
    armed = false;
    replaced = true;
    exec('ROLLBACK');
    // A different admission reads only the durable queue and registers itself. SQLite can reuse
    // the original uncommitted event ID, and its public payload and time are identical.
    const competing = s.store.queuedRun(f.id())!;
    const deadline =
      at +
      s.store.bundle(competing.owner, competing.agentId, competing.digest).agent.limits.timeoutMs;
    const itsProof = RunCheckpoints.prototype.startRun.call(
      s.store.runCheckpoints,
      competing,
      deadline,
      new AbortController().signal,
      (view) => ({ type: 'response.in_progress', data: { response: responseObject(view) } }),
    );
    assert.ok(typeof itsProof === 'function' && itsProof());
    s.store.runCheckpoints.release(competing);
    throw io();
  });
  const r = await f.post();
  assert.ok(replaced);
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error.run_id, f.id());
  assert.equal(f.dispatched(), 0);
  assert.equal(f.observed.length, 1);
  assert.equal(s.store.history(f.id()).filter((e) => e.type === 'response.in_progress').length, 1);
  assert.equal(s.store.run(f.id()).status, 'in_progress');
  assert.equal(s.auth.keyUsage(f.key).activeRuns, 1);
});

test('an uncertain start never streams an unconfirmed lifecycle event or runs its producer', async (t) => {
  const f = await fixture(t),
    db = f.s.store.db,
    exec = db.exec.bind(db);
  let armed = false;
  db.function('change_start', () => {
    armed = true;
    return 1;
  });
  db.exec(
    "CREATE TEMP TRIGGER change_start AFTER INSERT ON events WHEN NEW.type='response.in_progress' BEGIN SELECT change_start(); END",
  );
  t.mock.method(db, 'exec', (sql: string) => {
    exec(sql);
    if (sql === 'COMMIT' && armed) {
      armed = false;
      db.prepare(
        "UPDATE events SET payload='{}' WHERE run_id=? AND type='response.in_progress'",
      ).run(f.id());
      throw io();
    }
  });
  const response = await f.post(true),
    wire = await response.text();
  assert.match(wire, /effect_outcome_unknown/);
  assert.ok(!wire.includes('event: response.in_progress'));
  assert.equal(f.dispatched(), 0);
  assert.equal(f.observed.length, 0);
});

for (const mode of [
  'changed-event',
  'changed-summary',
  'session-column',
  'removed-event',
  'extra-start',
] as const)
  test('start readback rejects mismatching durable evidence: ' + mode, async (t) => {
    const f = await fixture(t),
      { s } = f,
      db = s.store.db,
      exec = db.exec.bind(db);
    let armed = false,
      lost = false;
    db.function('watch_start', () => {
      if (!lost) armed = true;
      return 1;
    });
    db.exec(
      "CREATE TEMP TRIGGER watch_start AFTER INSERT ON events WHEN NEW.type='response.in_progress' BEGIN SELECT watch_start(); END",
    );
    t.mock.method(db, 'exec', (sql: string) => {
      exec(sql);
      if (sql !== 'COMMIT' || !armed) return;
      armed = false;
      lost = true;
      const id = f.id();
      if (mode === 'changed-event')
        db.prepare(
          "UPDATE events SET payload='{}' WHERE run_id=? AND type='response.in_progress'",
        ).run(id);
      if (mode === 'changed-summary')
        db.prepare(
          "UPDATE run_summaries SET payload=json_set(payload,'$.newer',1) WHERE run_id=?",
        ).run(id);
      if (mode === 'session-column')
        db.prepare("UPDATE runs SET session_id='another-session' WHERE id=?").run(id);
      if (mode === 'removed-event')
        db.prepare("DELETE FROM events WHERE run_id=? AND type='response.in_progress'").run(id);
      if (mode === 'extra-start')
        db.prepare(
          "INSERT INTO events(run_id,type,time,payload) SELECT run_id,type,time,payload FROM events WHERE run_id=? AND type='response.in_progress'",
        ).run(id);
      throw io();
    });
    const reply = await f.post();
    assert.equal(reply.status, 409);
    assert.equal((await reply.json()).error.run_id, f.id());
    await s.kernel.close();
    assert.equal(f.dispatched(), 0);
    assert.equal(f.observed.length, 0);
    assert.equal(s.store.run(f.id()).status, 'in_progress');
    assert.equal(s.auth.keyUsage(f.key).activeRuns, 1);
  });
