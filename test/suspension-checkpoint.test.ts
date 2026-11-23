import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { RunEvent } from '../src/core/contracts.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { invocationSchema } from '../src/gateway/protocol.js';
import { guardedFixture } from './parked-fixture.js';
import { principal, secondToken, token, waitFor } from './helpers.js';

type F = Awaited<ReturnType<typeof guardedFixture>>;
type Boundary = 'opening' | 'suspension';
const eventOf = (b: Boundary) => (b === 'opening' ? 'run.requires_action' : 'run.parked');
const io = () =>
  Object.assign(Error('fixture: registration acknowledgement lost'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });
function submit(f: F, early = false) {
  const id = f.s.kernel.submit(
    f.s.auth.authenticate('Bearer ' + token),
    invocationSchema.parse({
      agent: 'agent/test',
      input: 'registration fixture',
      background: true,
    }),
  ).id;
  const observed: RunEvent[] = [];
  f.s.store.events.on(id, (e: RunEvent) => {
    if (e.type === 'run.requires_action' || e.type === 'run.parked') observed.push(e);
    if (early && e.type === 'run.requires_action')
      f.s.kernel.decide(principal, id, (e.data.approval as { id: string }).id, 'approve');
  });
  return { id, observed };
}
function intercept(
  t: TestContext,
  f: F,
  boundary: Boundary,
  change: (exec: (sql: string) => void, id: string) => void,
  readable = () => true,
) {
  const { db } = f.s.store,
    exec = db.exec.bind(db),
    prepare = f.s.store.prepare.bind(f.s.store);
  let armed = '',
    lost = false;
  const registrations: { token: string; event: number }[] = [];
  db.function('registering', (run, type) => {
    if (type === eventOf(boundary)) armed = String(run);
    return 1;
  });
  db.exec(
    "CREATE TEMP TRIGGER registration_watch AFTER INSERT ON events WHEN NEW.type IN ('run.requires_action','run.parked') BEGIN SELECT registering(NEW.run_id,NEW.type); END",
  );
  t.mock.method(db, 'exec', (sql: string) => {
    if (sql !== 'COMMIT' || !armed) return exec(sql);
    const id = armed;
    armed = '';
    const row =
      boundary === 'opening'
        ? db
            .prepare(
              "SELECT json_extract(payload,'$.openingReceipt.attempt') AS token,json_extract(payload,'$.openingReceipt.event') AS event FROM approvals WHERE run_id=? ORDER BY rowid DESC LIMIT 1",
            )
            .get(id)
        : db
            .prepare(
              "SELECT json_extract(payload,'$.checkpoint.suspension.registration.attempt') AS token,json_extract(payload,'$.checkpoint.suspension.registration.event') AS event FROM runs WHERE id=?",
            )
            .get(id);
    assert.ok(row);
    registrations.push({ token: String(row.token), event: Number(row.event) });
    if (lost) return exec(sql);
    lost = true;
    change(exec, id);
    throw io();
  });
  t.mock.method(f.s.store, 'prepare', (sql: string) => {
    if (lost && !readable() && sql.startsWith('SELECT 1 AS ' + boundary + '_confirmed')) throw io();
    return prepare(sql);
  });
  return { lost: () => lost, registrations };
}
for (const boundary of ['opening', 'suspension'] as const)
  for (const mode of [
    'commit',
    'rollback',
    'open-rollback',
    'delayed-commit',
    'delayed-rollback',
    'cancel-commit',
    'cancel-rollback',
    'restart-commit',
    'restart-rollback',
  ] as const)
    test(boundary + ' registration COMMIT: ' + mode, async (t) => {
      const f = await guardedFixture(t),
        { s } = f,
        rollback = mode.includes('rollback'),
        cancel = mode.startsWith('cancel');
      let readable = !mode.includes('-') || mode === 'open-rollback';
      const fault = intercept(
        t,
        f,
        boundary,
        (exec) => {
          if (mode !== 'open-rollback') exec(rollback ? 'ROLLBACK' : 'COMMIT');
        },
        () => readable,
      );
      const { id, observed } = submit(f, boundary === 'suspension');
      await waitFor(fault.lost);
      if (!readable) {
        const info = await s.request('GET', '/v1/runs/' + id),
          response = await s.request('GET', '/v1/responses/' + id);
        assert.equal(
          info.json()[boundary === 'opening' ? 'approval_open_confirmed' : 'suspension_confirmed'],
          false,
        );
        assert.equal(response.statusCode, 409);
        assert.equal(response.json().error.code, 'effect_outcome_unknown');
        assert.equal(response.json().error.run_id, id);
        assert.equal(response.headers['x-should-retry'], 'false');
        assert.equal((await s.request('GET', '/v1/runs/' + id + '/actions')).statusCode, 409);
        assert.equal(observed.filter((e) => e.type === eventOf(boundary)).length, 0);
        assert.equal(f.active(), 1);
        assert.equal(f.effects(), 0);
        assert.equal(s.driver.calls, 1);
        if (cancel) {
          assert.equal(
            (await s.request('POST', '/v1/responses/' + id + '/cancel', {}, secondToken))
              .statusCode,
            404,
          );
          assert.equal(
            (await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode,
            409,
          );
        }
        if (mode.startsWith('restart')) {
          await s.app.close();
          const g = await createGateway(
            s.config,
            new WorkerRuntime(
              s.runtime.config,
              s.runtime.handlers,
              new Map([['fixture', s.driver]]),
            ),
          );
          try {
            await g.listen();
            if (boundary === 'suspension' && !rollback) {
              assert.equal(
                (await g.kernel.wait(id, false, AbortSignal.timeout(7000))).status,
                'completed',
              );
              assert.equal(f.effects(), 1);
              assert.equal(s.driver.calls, 2);
            } else {
              assert.equal(g.store.run(id).status, 'interrupted');
              assert.equal(f.effects(), 0);
              assert.equal(s.driver.calls, 1);
              if (boundary === 'opening')
                assert.ok(g.store.approvals(id).every((a) => a.status !== 'approved'));
            }
            assert.equal(
              g.store.history(id).filter((e) => e.type === eventOf(boundary)).length,
              rollback ? 0 : 1,
            );
          } finally {
            await g.app.close();
          }
          return;
        }
        readable = true;
        await waitFor(() => !s.store.terminalPublications.issue(id));
      }
      if (boundary === 'opening' && !cancel) {
        await waitFor(
          () =>
            s.store.run(id).checkpoint.suspension?.kind === 'approval' &&
            s.kernel.stats().executing === 0,
        );
        const action = s.store.approvals(id)[0]!;
        assert.equal(action.status, 'pending');
        assert.equal(f.effects(), 0);
        await s.kernel.decide(principal, id, action.id, 'approve');
      }
      await waitFor(() => f.active() === 0);
      const history = s.store.history(id),
        events = history.filter((e) => e.type === eventOf(boundary)),
        applied = !(cancel && rollback);
      assert.equal(s.store.run(id).status, cancel ? 'cancelled' : 'completed');
      assert.equal(f.effects(), cancel ? 0 : 1);
      assert.equal(s.driver.calls, cancel ? 1 : 2);
      assert.equal(events.length, applied ? 1 : 0);
      assert.deepEqual(
        observed.filter((e) => e.type === eventOf(boundary)),
        events,
      );
      assert.equal(new Set(fault.registrations.map((x) => x.token)).size, 1);
      assert.match(fault.registrations[0]!.token, boundary === 'opening' ? /^open_/ : /^park_/);
      assert.equal(fault.registrations.length, rollback && !cancel ? 2 : 1);
      const publicInfo = JSON.stringify((await s.request('GET', '/v1/runs/' + id)).json());
      assert.ok(
        !publicInfo.includes('openingReceipt') &&
          !publicInfo.includes(fault.registrations[0]!.token),
      );
    });

for (const boundary of ['opening', 'suspension'] as const)
  for (const mode of [
    'continue',
    'cancel',
    'deadline',
    'new-generation',
    'cancel-replaced',
  ] as const)
    test('contended ' + boundary + ' registration: ' + mode, async (t) => {
      const f = await guardedFixture(t),
        { s, base } = f,
        other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
      const registrations = s.store.registrations,
        method = boundary === 'opening' ? 'open' : 'park';
      const original = registrations[method].bind(registrations);
      let locked = false;
      t.mock.method(registrations, method, (...args: Parameters<typeof original>) => {
        if (!locked) {
          locked = true;
          other.exec('BEGIN IMMEDIATE');
        }
        return Reflect.apply(original, registrations, args);
      });
      try {
        const { id } = submit(f, boundary === 'suspension');
        await waitFor(() => locked);
        const res = await fetch(base + '/health', { signal: AbortSignal.timeout(2000) });
        assert.equal(res.status, 200);
        await res.text();
        assert.ok(other.isTransaction && !s.store.db.isTransaction);
        assert.equal(f.effects(), 0);
        assert.equal(f.active(), 1);
        assert.equal(s.store.history(id).filter((e) => e.type === eventOf(boundary)).length, 0);
        const cancel = mode.startsWith('cancel') ? s.kernel.cancel(principal, id) : undefined;
        if (mode === 'new-generation' || mode === 'cancel-replaced')
          other
            .prepare(
              "UPDATE runs SET payload=json_set(payload,'$.metadata.new_generation','preserve') WHERE id=?",
            )
            .run(id);
        if (mode === 'deadline') {
          const now = Date.now,
            offset = s.store.run(id).checkpoint.deadlineAt! - now() + 1;
          t.mock.method(Date, 'now', () => now() + offset);
          const health = await fetch(base + '/health', { signal: AbortSignal.timeout(2000) });
          assert.equal(health.status, 200);
          await health.text();
        }
        other.exec('COMMIT');
        if (mode === 'new-generation' || mode === 'cancel-replaced') {
          if (cancel) await assert.rejects(cancel, { code: 'effect_outcome_unknown' });
          await assert.rejects(s.kernel.wait(id, false, AbortSignal.timeout(6000)), {
            code: 'effect_outcome_unknown',
          });
          assert.equal(s.store.run(id).metadata.new_generation, 'preserve');
          assert.equal(f.active(), 1);
          assert.equal(f.effects(), 0);
          return;
        }
        if (mode === 'continue' && boundary === 'opening') {
          await waitFor(
            () => !!s.store.run(id).checkpoint.suspension && s.kernel.stats().executing === 0,
          );
          await s.kernel.decide(principal, id, s.store.approvals(id)[0]!.id, 'approve');
        }
        const end = await (cancel ?? s.kernel.wait(id, false, AbortSignal.timeout(6000)));
        assert.equal(
          end.status,
          mode === 'continue' ? 'completed' : mode === 'cancel' ? 'cancelled' : 'incomplete',
        );
        if (mode === 'deadline') assert.equal(end.error?.code, 'run_timeout');
        assert.equal(f.effects(), mode === 'continue' ? 1 : 0);
        assert.equal(
          s.store.history(id).filter((e) => e.type === eventOf(boundary)).length,
          mode === 'continue' ? 1 : 0,
        );
      } finally {
        if (other.isTransaction) other.exec('ROLLBACK');
        other.close();
      }
    });

for (const damaged of [
  'open-audit',
  'park-audit',
  'request',
  'step',
  'missing-action',
  'registration',
  'deadline-extension',
  'later-queue',
] as const)
  test('a disputed pause cannot run an approved tool after restart: ' + damaged, async (t) => {
    const f = await guardedFixture(t),
      { s } = f,
      db = s.store.db;
    const injection = intercept(t, f, 'suspension', (exec, id) => {
      exec('COMMIT');
      if (damaged === 'open-audit' || damaged === 'park-audit')
        db.prepare('DELETE FROM events WHERE run_id=? AND type=?').run(
          id,
          damaged === 'open-audit' ? 'run.requires_action' : 'run.parked',
        );
      if (damaged === 'request')
        db.prepare(
          "UPDATE approvals SET payload=json_set(payload,'$.detail.other',1) WHERE run_id=?",
        ).run(id);
      if (damaged === 'missing-action') db.prepare('DELETE FROM approvals WHERE run_id=?').run(id);
      if (damaged === 'step')
        db.prepare(
          "UPDATE steps SET payload=json_set(payload,'$.arguments.substitute',1) WHERE run_id=?",
        ).run(id);
      if (damaged === 'registration')
        db.prepare(
          "UPDATE runs SET payload=json_set(payload,'$.checkpoint.suspension.registration.digest','other') WHERE id=?",
        ).run(id);
      if (damaged === 'deadline-extension')
        db.prepare(
          "UPDATE runs SET payload=json_set(payload,'$.checkpoint.deadlineAt',json_extract(payload,'$.checkpoint.deadlineAt')+5000) WHERE id=?",
        ).run(id);
      if (damaged === 'later-queue')
        db.prepare(
          "INSERT INTO events(run_id,time,type,payload) SELECT run_id,time,type,payload FROM events WHERE run_id=? AND type='run.parked'",
        ).run(id);
    });
    const { id, observed } = submit(f, true);
    await waitFor(injection.lost);
    await assert.rejects(s.kernel.wait(id, false, AbortSignal.timeout(5000)), {
      code: 'effect_outcome_unknown',
    });
    assert.ok(!observed.some((e) => e.type === 'run.parked'));
    assert.equal(f.active(), 1);
    assert.equal(f.effects(), 0);
    await s.app.close();
    const g = await createGateway(
      s.config,
      new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', s.driver]])),
    );
    try {
      await g.listen();
      await assert.rejects(g.kernel.wait(id, false, AbortSignal.timeout(5000)), {
        code: 'effect_outcome_unknown',
      });
      assert.equal(f.effects(), 0);
      assert.equal(s.driver.calls, 1);
      assert.equal(g.store.run(id).status, 'requires_action');
    } finally {
      await g.app.close();
    }
  });

test('a confirmed opening waits for its original sibling registrations, without repeating any tool or model', async (t) => {
  const f = await guardedFixture(t, 3),
    { s } = f;
  let readable = false;
  const injected = intercept(
    t,
    f,
    'opening',
    (exec) => exec('COMMIT'),
    () => readable,
  );
  const { id, observed } = submit(f);
  await waitFor(injected.lost);
  assert.equal((await s.request('GET', '/v1/responses/' + id)).statusCode, 409);
  assert.equal(observed.length, 0);
  assert.equal(f.effects(), 0);
  readable = true;
  await waitFor(
    () =>
      s.store.run(id).checkpoint.suspension?.approvalIds.length === 3 &&
      s.kernel.stats().executing === 0,
  );
  const actions = s.store.approvals(id),
    ids = new Set(actions.map((a) => a.id));
  assert.equal(ids.size, 3);
  assert.equal(s.driver.calls, 1);
  for (const a of actions) await s.kernel.decide(principal, id, a.id, 'approve');
  const end = await s.kernel.wait(id, false, AbortSignal.timeout(6000));
  assert.equal(end.status, 'completed');
  assert.equal(f.effects(), 3);
  assert.equal(s.driver.calls, 2);
  assert.equal(s.store.history(id).filter((e) => e.type === 'run.requires_action').length, 3);
});

test('a local opening retry stages one webhook and never fails the run on a post-commit wake error', async (t) => {
  const f = await guardedFixture(t),
    { s } = f,
    previous = s.store.stageWebhook;
  let staged = 0,
    notified = 0;
  s.store.db.exec(
    'CREATE TEMP TABLE registration_outbox(source INTEGER PRIMARY KEY,action TEXT NOT NULL UNIQUE)',
  );
  s.store.stageWebhook = (run, e) => {
    if (e.type !== 'run.requires_action') return previous?.(run, e);
    assert.ok(s.store.db.isTransaction);
    staged++;
    s.store
      .prepare('INSERT INTO registration_outbox VALUES(?,?)')
      .run(e.id, (e.data.approval as { id: string }).id);
    return () => {
      notified++;
      throw Error('fixture: post-commit wake unavailable');
    };
  };
  intercept(t, f, 'opening', (exec) => exec('ROLLBACK'));
  const { id, observed } = submit(f);
  await waitFor(() => !!s.store.run(id).checkpoint.suspension && s.kernel.stats().executing === 0);
  const action = s.store.approvals(id)[0]!,
    source = s.store.prepare('SELECT * FROM registration_outbox').all();
  assert.equal(staged, 2);
  assert.equal(notified, 1);
  assert.equal(source.length, 1);
  assert.equal(source[0]!.source, observed.find((e) => e.type === 'run.requires_action')!.id);
  assert.equal(source[0]!.action, action.id);
  await s.kernel.decide(principal, id, action.id, 'approve');
  assert.equal((await s.kernel.wait(id, false, AbortSignal.timeout(6000))).status, 'completed');
  assert.equal(f.effects(), 1);
});

for (const boundary of ['opening', 'suspension'] as const)
  test(
    'another registration with identical event bytes cannot claim our ' + boundary,
    async (t) => {
      const f = await guardedFixture(t),
        { s } = f,
        db = s.store.db,
        tokens: string[] = [],
        eventIds: number[] = [];
      let at: number | undefined;
      const clock = Date.now;
      t.mock.method(Date, 'now', () => at ?? clock());
      const mark = (id: string) => {
        const r =
          boundary === 'opening'
            ? db
                .prepare(
                  "SELECT json_extract(payload,'$.openingReceipt.attempt') AS nonce,json_extract(payload,'$.openingReceipt.event') AS e FROM approvals WHERE run_id=?",
                )
                .get(id)
            : db
                .prepare(
                  "SELECT json_extract(payload,'$.checkpoint.suspension.registration.attempt') AS nonce,json_extract(payload,'$.checkpoint.suspension.registration.event') AS e FROM runs WHERE id=?",
                )
                .get(id);
        tokens.push(String(r!.nonce));
        eventIds.push(Number(r!.e));
        return r!;
      };
      const injected = intercept(t, f, boundary, (exec, id) => {
        const first = mark(id);
        const event = db
          .prepare('SELECT time,payload FROM events WHERE id=?')
          .get(Number(first.e))!;
        at = Number(event.time);
        const data = JSON.parse(String(event.payload));
        exec('ROLLBACK');
        const other = s.store.run(id),
          signal = new AbortController().signal;
        const result =
          boundary === 'opening'
            ? s.store.registrations.open(other, data.approval, signal)
            : s.store.registrations.park(other, 'approval', data.approval_ids, signal);
        assert.equal(result, undefined);
        mark(id);
        at = undefined;
      });
      const { id } = submit(f);
      await waitFor(injected.lost);
      await assert.rejects(s.kernel.wait(id, false, AbortSignal.timeout(6000)), {
        code: 'effect_outcome_unknown',
      });
      assert.equal(tokens.length, 2);
      assert.notEqual(tokens[0], tokens[1]);
      assert.equal(eventIds[0], eventIds[1]);
      assert.equal(s.store.history(id).filter((e) => e.type === eventOf(boundary)).length, 1);
      assert.equal(f.active(), 1);
      assert.equal(f.effects(), 0);
    },
  );
