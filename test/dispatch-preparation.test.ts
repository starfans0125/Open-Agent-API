import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { capabilitySchema, type RunEvent } from '../src/core/contracts.js';
import { makeBundle } from '../src/lang/bundle.js';
import { invocationSchema } from '../src/gateway/protocol.js';
import { agent, FixtureModel, principal, setup, token, waitFor } from './helpers.js';

async function fixture(t: TestContext, count = 1) {
  const s = await setup(
    new FixtureModel((_a, messages) =>
      messages.some((m) => m.role === 'tool')
        ? { text: 'done' }
        : {
            calls: Array.from({ length: count }, (_, i) => ({
              id: 'call-' + i,
              name: 'count',
              arguments: { n: i },
            })),
          },
    ),
  );
  const base = await s.listen(),
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  t.after(async () => {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    await s.cleanup();
  });
  const cap = capabilitySchema.parse({
    id: 'fixture/count',
    version: '1',
    description: 'local counter',
    placement: 'host-bound',
    nodeId: 'local',
    effect: 'write',
    inputSchema: { type: 'object' },
  });
  s.runtime.config.tools.push({
    reference: 'count',
    capability: cap,
    handler: { kind: 'read_directory', root: s.dir },
  });
  let calls = 0,
    sends = 0;
  const execute = s.runtime.execute.bind(s.runtime);
  t.mock.method(s.runtime, 'execute', (...args: Parameters<typeof execute>) => {
    if (args[0].kind === 'tool') sends++;
    return execute(...args);
  });
  s.runtime.handlers.set('count', async () => ({ value: ++calls }));
  s.store.publish(
    'owner',
    makeBundle(
      agent({
        tools: [{ name: 'count', capability: cap, handler: { kind: 'node', reference: 'count' } }],
      }),
    ),
  );
  return {
    s,
    base,
    other,
    calls: () => calls,
    sends: () => sends,
    submit: () =>
      s.kernel.submit(
        principal,
        invocationSchema.parse({ agent: 'agent/test', input: 'only the fixture counter' }),
      ),
  };
}

for (const phase of ['single-queue', 'window', 'start'] as const)
  test(
    'HTTP cancellation is received under the lock before ' + phase + ' can dispatch',
    async (t) => {
      const { s, base, other, calls, sends, submit } = await fixture(t, phase === 'window' ? 3 : 1);
      const prepare = s.store.prepareSteps.bind(s.store);
      let signal: AbortSignal | undefined,
        waits = 0;
      t.mock.method(s.store, 'prepareSteps', (...args: Parameters<typeof prepare>) => {
        const event = args[1][0]?.event;
        if (!signal && event?.type === (phase === 'start' ? 'tool.started' : 'tool.queued')) {
          other.exec('BEGIN IMMEDIATE');
          signal = args[2];
          const p = prepare(...args);
          assert.ok(p instanceof Promise);
          waits++;
          return p;
        }
        return prepare(...args);
      });
      const run = submit();
      await waitFor(() => waits === 1);
      const health = await fetch(base + '/health');
      assert.equal(health.status, 200);
      await health.text();
      const cancel = fetch(base + '/v1/responses/' + run.id + '/cancel', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(20_000),
      });
      void cancel.catch(() => {});
      await waitFor(() => signal?.aborted === true);
      assert.ok(other.isTransaction);
      assert.equal(s.store.db.isTransaction, false);
      assert.equal(sends(), 0);
      assert.ok(!s.store.history(run.id).some((e) => e.type === 'tool.started'));
      if (phase !== 'start') assert.equal(s.store.steps(run.id).length, 0);
      other.exec('ROLLBACK');
      const reply = await cancel;
      assert.equal((await reply.json()).status, 'cancelled');
      assert.equal(calls(), 0);
      assert.equal(sends(), 0);
      assert.equal(s.driver.calls, 1);
      assert.ok(!s.store.history(run.id).some((e) => e.type === 'tool.started'));
    },
  );

test('a successful parallel window waits for its entire queue receipt and does not double-register a sibling', async (t) => {
  const { s, other, calls, submit } = await fixture(t, 3),
    prepare = s.store.prepareSteps.bind(s.store);
  let waits = 0;
  t.mock.method(s.store, 'prepareSteps', (...args: Parameters<typeof prepare>) => {
    if (args[1].length === 3) {
      waits++;
      other.exec('BEGIN IMMEDIATE');
    }
    return prepare(...args);
  });
  const run = submit();
  await waitFor(() => waits === 1);
  assert.equal(calls(), 0);
  assert.deepEqual(s.store.steps(run.id), []);
  other.exec('ROLLBACK');
  assert.equal((await s.kernel.wait(run.id)).status, 'completed');
  assert.equal(calls(), 3);
  const events = s.store
    .history(run.id)
    .filter((e) => ['tool.queued', 'tool.started', 'tool.completed'].includes(e.type));
  assert.deepEqual(
    events.slice(0, 3).map((e) => e.type),
    Array(3).fill('tool.queued'),
  );
  for (const step of s.store.steps(run.id))
    assert.deepEqual(
      events.filter((e) => e.data.step_id === step.id).map((e) => e.type),
      ['tool.queued', 'tool.started', 'tool.completed'],
    );
});

for (const mode of [
  'committed',
  'rolled-back',
  'unreadable',
  'changed',
  'removed',
  'handoff',
] as const)
  test('dispatch uses the exact committed start record and event: ' + mode, async (t) => {
    const { s, calls, sends, submit } = await fixture(t),
      db = s.store.db,
      exec = db.exec.bind(db),
      prepare = s.store.prepare.bind(s.store);
    let armed = false,
      acks = 0,
      inserts = 0;
    const notices: RunEvent[] = [];
    const io = () =>
      Object.assign(new Error('fixture lost acknowledgement'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 10,
      });
    db.function('mark_start', () => {
      armed = true;
      inserts++;
      return 1;
    });
    db.exec(
      "CREATE TEMP TRIGGER mark_start AFTER INSERT ON events WHEN NEW.type='tool.started' BEGIN SELECT mark_start(); END",
    );
    t.mock.method(db, 'exec', (sql: string) => {
      if (armed && sql === 'COMMIT') {
        armed = false;
        if (!acks && mode !== 'handoff') {
          exec(mode === 'rolled-back' ? 'ROLLBACK' : sql);
          acks++;
          if (mode === 'changed')
            exec(
              "UPDATE steps SET payload=json_set(payload,'$.status','uncertain','$.result',json('{\"value\":\"other evidence\"}'))",
            );
          if (mode === 'removed') exec("DELETE FROM events WHERE type='tool.started'");
          throw io();
        }
      }
      return exec(sql);
    });
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (
        mode === 'unreadable' &&
        acks &&
        sql.includes('FROM runs r WHERE r.id=$run') &&
        sql.includes('json_each($events)')
      )
        throw io();
      return prepare(sql);
    });
    const run = submit();
    s.store.events.on(run.id, (e: RunEvent) => {
      if (e.type === 'tool.started') {
        notices.push(e);
        if (mode === 'handoff')
          exec(
            "UPDATE steps SET payload=json_set(payload,'$.status','uncertain','$.result',json('{\"value\":\"other evidence\"}'))",
          );
      }
    });
    const done = await s.kernel.wait(run.id, false, AbortSignal.timeout(18_000));
    assert.equal(inserts, 1);
    assert.equal(db.isTransaction, false);
    assert.equal(calls(), mode === 'committed' ? 1 : 0);
    assert.equal(sends(), calls());
    const notified = mode === 'committed' || mode === 'handoff';
    assert.equal(notices.length, notified ? 1 : 0);
    const step = s.store.steps(run.id)[0]!,
      events = s.store.history(run.id),
      starts = events.filter((e) => e.type === 'tool.started');
    assert.equal(starts.length, ['rolled-back', 'removed'].includes(mode) ? 0 : 1);
    if (notified) assert.deepEqual(notices, starts);
    if (mode === 'committed') {
      assert.equal(done.status, 'completed');
      assert.equal(step.status, 'completed');
    } else if (mode === 'changed' || mode === 'handoff') {
      assert.equal(done.status, 'interrupted');
      assert.equal(step.status, 'uncertain');
      assert.equal(step.result?.value, 'other evidence');
      assert.ok(!events.some((e) => e.type === 'tool.failed'));
    } else {
      assert.equal(step.status, 'failed');
      assert.equal(done.status, 'failed');
      assert.equal(events.find((e) => e.type === 'tool.failed')?.data.dispatched, false);
    }
  });

test('expiry refuses a still-locked start and restores the configured connection policy', async (t) => {
  const { s, base, other, submit, sends } = await fixture(t);
  s.store.db.exec('PRAGMA busy_timeout=40');
  const prepare = s.store.prepareSteps.bind(s.store);
  let rejected = false;
  t.mock.method(s.store, 'prepareSteps', (...args: Parameters<typeof prepare>) => {
    if (args[1][0]?.event?.type === 'tool.started') {
      other.exec('BEGIN IMMEDIATE');
      const p = prepare(...args);
      assert.ok(p instanceof Promise);
      return p.catch((e) => {
        rejected = true;
        throw e;
      });
    }
    return prepare(...args);
  });
  const run = submit();
  await waitFor(() => rejected);
  assert.ok(other.isTransaction);
  assert.equal(sends(), 0);
  const health = await fetch(base + '/health');
  await health.text();
  assert.equal(health.status, 200);
  assert.equal(s.store.prepare('PRAGMA busy_timeout').get()!.timeout, 40);
  other.exec('ROLLBACK');
  assert.equal((await s.kernel.wait(run.id)).status, 'failed');
  assert.equal(sends(), 0);
});

test('a reentrant cancellation after the start receipt but before handoff does not run the tool', async (t) => {
  const { s, calls, sends, submit } = await fixture(t);
  const run = submit();
  let cancelled: ReturnType<typeof s.kernel.cancel> | undefined;
  s.store.events.on(run.id, (e: RunEvent) => {
    if (e.type === 'tool.started') cancelled = s.kernel.cancel(principal, run.id);
  });
  const saved = await s.kernel.wait(run.id, false, AbortSignal.timeout(18_000));
  assert.equal((await cancelled)?.status, 'cancelled');
  assert.equal(saved.status, 'cancelled');
  assert.equal(calls(), 0);
  assert.equal(sends(), 0);
  assert.equal(s.store.history(run.id).filter((e) => e.type === 'tool.started').length, 1);
});

for (const drift of ['newer-evidence', 'turn', 'subject'] as const)
  test('a refused handoff cannot use stale memory to overwrite ' + drift, async (t) => {
    const { s, submit, calls, sends } = await fixture(t),
      run = submit();
    s.store.events.on(run.id, (e: RunEvent) => {
      if (e.type !== 'tool.started') return;
      s.store
        .prepare(
          "UPDATE runs SET payload=json_set(payload,'$.metadata.fixture_newer','retained') WHERE id=?",
        )
        .run(run.id);
      if (drift === 'subject')
        s.store.prepare("UPDATE runs SET subject='different-partition' WHERE id=?").run(run.id);
      else if (drift === 'turn')
        s.store
          .prepare("UPDATE runs SET payload=json_set(payload,'$.checkpoint.turn',999) WHERE id=?")
          .run(run.id);
      else
        s.store
          .prepare(
            "UPDATE steps SET payload=json_set(payload,'$.status','completed','$.result',json('{\"value\":\"already recorded\"}')) WHERE id=?",
          )
          .run(String(e.data.step_id));
    });
    const wait = s.kernel.wait(run.id, false, AbortSignal.timeout(12_000));
    if (drift === 'newer-evidence') {
      const done = await wait;
      assert.equal(done.status, 'interrupted');
      assert.equal(done.metadata.fixture_newer, 'retained');
      const step = s.store.steps(run.id)[0]!;
      assert.equal(step.status, 'completed');
      assert.equal(step.result?.value, 'already recorded');
    } else {
      await assert.rejects(wait, { code: 'effect_outcome_unknown', runId: run.id });
      await waitFor(() => s.kernel.stats().executing === 0);
      const stored = s.store.run(run.id);
      assert.equal(stored.status, 'in_progress');
      assert.equal(stored.metadata.fixture_newer, 'retained');
      if (drift === 'turn') assert.equal(stored.checkpoint.turn, 999);
      else assert.equal(stored.subject, 'different-partition');
      assert.ok(s.store.terminalPublications.issue(run.id));
      assert.ok(
        !s.store
          .history(run.id)
          .some((e) =>
            ['response.failed', 'response.incomplete', 'response.completed'].includes(e.type),
          ),
      );
    }
    assert.equal(calls(), 0);
    assert.equal(sends(), 0);
    assert.ok(!s.store.history(run.id).some((e) => e.type === 'tool.failed'));
  });

test('an expired run is refused even before its timer callback has had a turn', async (t) => {
  const { s, calls, sends, submit } = await fixture(t),
    now = Date.now.bind(Date);
  const run = submit();
  s.store.events.on(run.id, (e: RunEvent) => {
    if (e.type === 'tool.started') t.mock.method(Date, 'now', () => now() + 3_600_000);
  });
  const done = await s.kernel.wait(run.id, false, AbortSignal.timeout(18_000));
  assert.equal(done.status, 'incomplete');
  assert.equal(done.error?.code, 'run_timeout');
  assert.equal(calls(), 0);
  assert.equal(sends(), 0);
});

for (const mode of ['missing', 'async-proof', 'changed-arguments', 'cancel-in-proof'] as const)
  test(
    'the handoff must have a live synchronous receipt for the actual tool input: ' + mode,
    async (t) => {
      const { s, submit, calls, sends } = await fixture(t),
        execute = s.hub.execute.bind(s.hub);
      t.mock.method(s.hub, 'execute', (...args: Parameters<typeof execute>) => {
        const work = args[0],
          original = args[4]?.onStart;
        if (work.kind === 'tool' && original)
          args[4] = {
            ...args[4],
            onStart: async (node, fence) => {
              if (mode === 'missing') return;
              if (mode === 'async-proof') {
                fence.verifyAtHandoff((async () => {}) as unknown as () => undefined);
                return;
              }
              await original(node, fence);
              if (mode === 'changed-arguments') work.arguments.n = 99;
              else
                fence.verifyAtHandoff(() => {
                  void s.kernel.cancel(principal, work.context.runId);
                });
            },
          };
        return execute(...args);
      });
      const run = submit(),
        done = await s.kernel.wait(run.id, false, AbortSignal.timeout(20_000));
      assert.notEqual(done.status, 'completed');
      assert.equal(sends(), 0);
      assert.equal(calls(), 0);
      if (mode === 'cancel-in-proof') assert.equal(done.status, 'cancelled');
      if (mode === 'changed-arguments')
        assert.deepEqual(s.store.steps(run.id)[0]!.arguments, { n: 0 });
    },
  );

test('a locked native start can be cancelled without executing an opaque adapter', async (t) => {
  const s = await setup(),
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  let sends = 0,
    waiting = false;
  try {
    s.hub.addLocal(
      { nodeId: 'opaque', owner: 'owner', token: 'fixture', agents: ['*'], capabilities: ['*'] },
      {
        advertisement: () => ({
          nodeId: 'opaque',
          providers: [],
          natives: ['adapter/test'],
          capabilities: [],
          warm: [],
          concurrency: 1,
        }),
        install: async () => {},
        close: async () => {},
        execute: async () => {
          sends++;
          return { text: 'unexpected', usage: null, nativeState: {} };
        },
      },
    );
    s.store.publish('owner', makeBundle(agent({ engine: 'adapter/test', model: 'default' })));
    const prep = s.store.prepareSteps.bind(s.store);
    t.mock.method(s.store, 'prepareSteps', (...args: Parameters<typeof prep>) => {
      if (args[1][0]?.step.callId === 'native' && args[1][0].step.status === 'running') {
        other.exec('BEGIN IMMEDIATE');
        const p = prep(...args);
        assert.ok(p instanceof Promise);
        waiting = true;
        return p;
      }
      return prep(...args);
    });
    const run = s.kernel.submit(
      principal,
      invocationSchema.parse({ agent: 'agent/test', input: 'fixture' }),
    );
    await waitFor(() => waiting);
    const cancelled = s.kernel.cancel(principal, run.id);
    other.exec('ROLLBACK');
    assert.equal((await cancelled).status, 'cancelled');
    assert.equal(sends, 0);
    const step = s.store.steps(run.id)[0]!;
    assert.notEqual(step.status, 'running');
    assert.notEqual(step.status, 'uncertain');
    assert.equal(step.startedAt, undefined);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    await s.cleanup();
  }
});
