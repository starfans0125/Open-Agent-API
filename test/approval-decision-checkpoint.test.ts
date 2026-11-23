import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { RunEvent } from '../src/core/contracts.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { makeBundle } from '../src/lang/bundle.js';
import { ApprovalDecisions } from '../src/store/approval-decisions.js';
import { FileWriter } from '../src/store/file-writer.js';
import { TerminalPublications } from '../src/store/terminal-publication.js';
import { agent, principal, secondToken, setup, token, waitFor } from './helpers.js';
import { isWake, parkedFixture } from './parked-fixture.js';

const io = () =>
  Object.assign(Error('fixture: decision receipt unavailable'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });
type Gateway = Awaited<ReturnType<typeof setup>>;
function intercept(
  t: TestContext,
  s: Gateway,
  act: (execute: (sql: string) => void) => void,
  readable = () => true,
) {
  const db = s.store.db,
    execute = db.exec.bind(db),
    prepare = s.store.prepare.bind(s.store);
  let armed = false,
    lost = false;
  db.function('decision_written', () => {
    if (!lost) armed = true;
    return 1;
  });
  db.exec(
    "CREATE TEMP TRIGGER decision_ack AFTER INSERT ON events WHEN NEW.type='approval.resolved' BEGIN SELECT decision_written(); END",
  );
  t.mock.method(db, 'exec', (sql: string) => {
    if (sql !== 'COMMIT' || !armed) return execute(sql);
    armed = false;
    lost = true;
    act(execute);
    throw io();
  });
  t.mock.method(s.store, 'prepare', (sql: string) => {
    if (lost && !readable() && sql.startsWith('SELECT 1 AS decision_confirmed')) throw io();
    return prepare(sql);
  });
  return () => lost;
}
for (const mode of [
  'commit',
  'deny',
  'rollback',
  'open',
  'delayed-commit',
  'delayed-rollback',
  'cancel-commit',
  'cancel-rollback',
  'restart-commit',
  'restart-rollback',
] as const)
  test('manual approval decision COMMIT: ' + mode, async (t) => {
    const f = await parkedFixture(t),
      { s, id } = f,
      a = f.a[0]!,
      url = '/v1/runs/' + id + '/actions/' + a.id,
      rollback = mode.includes('rollback') || mode === 'open',
      cancel = mode.startsWith('cancel');
    let readable = !mode.includes('-');
    const lost = intercept(
      t,
      s,
      (exec) => {
        if (mode !== 'open') exec(rollback ? 'ROLLBACK' : 'COMMIT');
      },
      () => readable,
    );
    const observed: RunEvent[] = [],
      actions: string[] = [];
    s.store.events.on(id, (e: RunEvent) => {
      if (e.type === 'approval.resolved') observed.push(e);
    });
    s.store.events.on('approval:' + a.id, (action) => actions.push(action.status));
    const decision = mode === 'deny' ? 'deny' : 'approve';
    const reply = await s.request('POST', url, { decision, response: { ack: 'original' } });
    assert.ok(lost());
    if (!readable) {
      assert.equal(reply.statusCode, 409);
      assert.equal(reply.headers['x-should-retry'], 'false');
      assert.equal(reply.json().error.code, 'effect_outcome_unknown');
      assert.equal(reply.json().error.run_id, id);
      assert.equal(
        (await s.request('GET', '/v1/runs/' + id)).json().approval_decision_confirmed,
        false,
      );
      assert.equal((await s.request('GET', '/v1/responses/' + id)).statusCode, 409);
      assert.equal((await s.request('GET', '/v1/runs/' + id + '/actions')).statusCode, 409);
      assert.equal((await s.request('GET', url + '/content')).statusCode, 409);
      assert.equal(
        (await s.request('POST', url, { decision: 'deny' })).json().error.code,
        'effect_outcome_unknown',
      );
      assert.deepEqual(actions, []);
      assert.deepEqual(observed, []);
      assert.equal(f.effects(), 0);
      assert.equal(f.active(), 1);
      if (cancel) {
        assert.equal(
          (await s.request('POST', '/v1/responses/' + id + '/cancel', {}, secondToken)).statusCode,
          404,
        );
        assert.equal((await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode, 409);
      }
      if (mode.startsWith('restart')) {
        await s.app.close();
        const reopened = await createGateway(
          s.config,
          new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', s.driver]])),
        );
        try {
          await reopened.listen();
          if (!rollback) {
            assert.equal(
              (await reopened.kernel.wait(id, false, AbortSignal.timeout(5000))).status,
              'completed',
            );
            assert.equal(f.effects(), 1);
          } else {
            assert.notEqual(reopened.store.getApproval(a.id, 'owner').status, 'approved');
            assert.equal(f.effects(), 0);
            assert.equal(s.driver.calls, 1);
          }
          assert.equal(
            reopened.store.history(id).filter((e) => e.type === 'approval.resolved').length,
            rollback ? 0 : 1,
          );
        } finally {
          await reopened.app.close();
        }
        return;
      }
      readable = true;
      await waitFor(() => !s.store.approvalDecisions.has(id));
    } else assert.equal(reply.statusCode, rollback ? 500 : 200);
    if (rollback && !cancel) {
      assert.equal(s.store.getApproval(a.id, 'owner').status, 'pending');
      assert.equal(s.store.run(id).status, 'requires_action');
      assert.deepEqual(actions, []);
      assert.deepEqual(observed, []);
      assert.equal(f.effects(), 0);
      assert.equal(f.active(), 1);
      // A proven rollback does not silently cast a vote later. The operator can choose the opposite.
      assert.equal((await s.request('POST', url, { decision: 'deny' })).statusCode, 200);
    }
    await waitFor(() => f.active() === 0);
    const denied = (rollback && !cancel) || mode === 'deny',
      history = s.store.history(id),
      saved = s.store.run(id);
    const audits = history.filter((e) => e.type === 'approval.resolved');
    assert.equal(saved.status, cancel ? 'cancelled' : denied ? 'failed' : 'completed');
    if (denied) assert.equal(saved.error?.code, 'permission_denied');
    assert.equal(f.effects(), cancel || denied ? 0 : 1);
    assert.equal(s.driver.calls, cancel || denied ? 1 : 2);
    assert.equal(history.filter(isWake).length, cancel || denied ? 0 : 1);
    assert.equal(audits.length, cancel && rollback ? 0 : 1);
    assert.deepEqual(observed, audits);
    assert.deepEqual(actions, cancel && rollback ? ['expired'] : [denied ? 'denied' : 'approved']);
    const inspector = (await s.request('GET', '/v1/runs/' + id)).json();
    assert.ok(!JSON.stringify(inspector).includes('decisionReceipt'));
    assert.ok(!(await s.request('GET', url + '/content')).body.includes('decisionReceipt'));
    if (audits.length) {
      assert.deepEqual(Object.keys(audits[0]!.data).sort(), ['actor', 'approval_id', 'decision']);
      assert.equal(
        (await s.request('POST', url, { decision: 'approve' })).json().error.code,
        'stale_approval',
      );
    }
  });

for (const mode of [
  'approve',
  'two-votes',
  'cancel',
  'expired',
  'foreign-run',
  'tampered-action',
] as const)
  test('contended operator decision: ' + mode, async (t) => {
    const f = await parkedFixture(t),
      { s, id } = f,
      a = f.a[0]!,
      url = '/v1/runs/' + id + '/actions/' + a.id,
      other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
    try {
      other.exec('BEGIN IMMEDIATE');
      const body = { nested: { value: 'original' } },
        first = s.kernel.decide(principal, id, a.id, 'approve', body);
      assert.ok(first instanceof Promise);
      const outcome = first.then(
        () => undefined,
        (err: unknown) => err as { code: string },
      );
      body.nested.value = 'later';
      assert.equal(s.store.getApproval(a.id, 'owner').status, 'pending');
      const health = await fetch(f.base + '/health', { signal: AbortSignal.timeout(2000) });
      await health.text();
      assert.equal(health.status, 200);
      assert.ok(other.isTransaction && !s.store.db.isTransaction);
      assert.equal(f.active(), 1);
      assert.equal(f.effects(), 0);
      if (mode === 'two-votes')
        assert.throws(() => s.kernel.decide(principal, id, a.id, 'deny'), {
          code: 'stale_approval',
        });
      const cancel = mode === 'cancel' ? s.kernel.cancel(principal, id) : undefined;
      if (mode === 'foreign-run')
        other
          .prepare(
            "UPDATE runs SET payload=json_set(payload,'$.metadata.other_generation',1) WHERE id=?",
          )
          .run(id);
      if (mode === 'tampered-action')
        other
          .prepare(
            "UPDATE approvals SET payload=json_set(payload,'$.detail.other_call',1) WHERE id=?",
          )
          .run(a.id);
      if (mode === 'expired') {
        const now = Date.now,
          offset = a.expiresAt - now() + 1;
        t.mock.method(Date, 'now', () => now() + offset);
      }
      other.exec('COMMIT');
      const err = await outcome;
      if (mode === 'foreign-run' || mode === 'tampered-action') {
        assert.equal(
          err?.code,
          mode === 'foreign-run' ? 'effect_outcome_unknown' : 'stale_approval',
        );
        assert.equal(s.store.getApproval(a.id, 'owner').status, 'pending');
        assert.equal(f.effects(), 0);
        assert.equal(f.active(), 1);
        assert.equal(s.store.history(id).filter((e) => e.type === 'approval.resolved').length, 0);
        return;
      }
      if (mode === 'cancel') {
        assert.equal(err?.code, 'cancelled');
        assert.equal((await cancel)!.status, 'cancelled');
        assert.equal(f.effects(), 0);
        assert.equal(s.store.getApproval(a.id, 'owner').status, 'expired');
        return;
      }
      if (mode === 'expired') {
        assert.equal(err?.code, 'stale_approval');
        assert.equal(
          (await s.kernel.wait(id, false, AbortSignal.timeout(5000))).error?.code,
          'approval_expired',
        );
        assert.equal(f.effects(), 0);
        return;
      }
      assert.equal(err, undefined);
      assert.equal((await s.kernel.wait(id, false, AbortSignal.timeout(5000))).status, 'completed');
      assert.deepEqual(s.store.getApproval(a.id, 'owner').response, {
        nested: { value: 'original' },
      });
      assert.equal(s.store.history(id).filter((e) => e.type === 'approval.resolved').length, 1);
      assert.equal(f.effects(), 1);
      assert.equal((await s.request('POST', url, { decision: 'deny' })).statusCode, 409);
    } finally {
      if (other.isTransaction) other.exec('ROLLBACK');
      other.close();
    }
  });

for (const mode of ['disconnect', 'changed-grants'] as const)
  test('a queued HTTP approval keeps its original request grant: ' + mode, async (t) => {
    const f = await parkedFixture(t),
      { s, id } = f,
      a = f.a[0]!,
      writer = new DatabaseSync(path.join(s.store.root, 'state.sqlite')),
      ctl = new AbortController();
    const original = s.auth.revalidate.bind(s.auth);
    let reduced = false;
    t.mock.method(s.auth, 'revalidate', (header: string | undefined) => {
      const grant = original(header);
      return reduced ? { ...grant, agents: [] } : grant;
    });
    try {
      writer.exec('BEGIN IMMEDIATE');
      const sent = fetch(f.base + '/v1/runs/' + id + '/actions/' + a.id, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' }),
        signal: ctl.signal,
      });
      const observed = sent.then(
        (r) => r,
        () => undefined,
      );
      await waitFor(() => s.store.approvalDecisions.has(id));
      if (mode === 'disconnect') ctl.abort();
      else reduced = true;
      await waitFor(() => !s.store.approvalDecisions.has(id));
      const r = await observed;
      if (mode === 'changed-grants') {
        assert.equal(r?.status, 403);
        assert.equal((await r!.json()).error.code, 'authorization_changed');
      }
      assert.ok(writer.isTransaction);
      writer.exec('ROLLBACK');
      assert.equal(s.store.getApproval(a.id, 'owner').status, 'pending');
      assert.equal(f.effects(), 0);
      assert.equal(s.store.history(id).filter((e) => e.type === 'approval.resolved').length, 0);
    } finally {
      ctl.abort();
      if (writer.isTransaction) writer.exec('ROLLBACK');
      writer.close();
    }
  });

for (const mode of ['missing-audit', 'different-actor', 'different-response'] as const)
  test('a disputed operator decision cannot authorize work after reopen: ' + mode, async (t) => {
    const f = await parkedFixture(t),
      { s, id } = f,
      db = s.store.db,
      a = f.a[0]!;
    intercept(t, s, (exec) => {
      exec('COMMIT');
      if (mode === 'missing-audit')
        db.prepare("DELETE FROM events WHERE run_id=? AND type='approval.resolved'").run(id);
      if (mode === 'different-actor')
        db.prepare(
          "UPDATE events SET payload=json_set(payload,'$.actor','other') WHERE run_id=? AND type='approval.resolved'",
        ).run(id);
      if (mode === 'different-response')
        db.prepare(
          "UPDATE approvals SET payload=json_set(payload,'$.response.substitute',1) WHERE id=?",
        ).run(a.id);
    });
    assert.throws(() => f.approve(), { code: 'effect_outcome_unknown' });
    assert.equal(f.effects(), 0);
    assert.equal(f.observed.length, 0);
    assert.equal(f.active(), 1);
    await s.app.close();
    const reopened = await createGateway(
      s.config,
      new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', s.driver]])),
    );
    try {
      await reopened.listen();
      await assert.rejects(reopened.kernel.wait(id, false, AbortSignal.timeout(5000)), {
        code: 'effect_outcome_unknown',
      });
      assert.equal(reopened.store.terminalPublications.issue(id)?.boundary, 'decision');
      assert.equal(reopened.store.run(id).status, 'requires_action');
      assert.equal(f.effects(), 0);
      assert.equal(s.driver.calls, 1);
    } finally {
      await reopened.app.close();
    }
  });

test('a manual decision confirmed in its observer may be cancelled before dispatch', async (t) => {
  const f = await parkedFixture(t),
    { s, id } = f;
  let cancelled: ReturnType<typeof s.kernel.cancel> | undefined;
  s.store.events.once('approval:' + f.a[0]!.id, () => {
    cancelled = s.kernel.cancel(principal, id);
  });
  await f.approve();
  assert.ok(cancelled);
  assert.equal((await cancelled).status, 'cancelled');
  assert.equal(f.effects(), 0);
  assert.equal(f.observed.length, 0);
  assert.equal(f.active(), 0);
});

for (const mode of ['confirm', 'cancel', 'cancel-locked', 'change-in-observer'] as const)
  test('native approval waits for the audit rather than the status alone: ' + mode, async (t) => {
    const cancel = mode !== 'confirm';
    const s = await setup(undefined, { approvalTimeoutMs: 60000 });
    t.after(() => s.cleanup());
    const base = await s.listen();
    let handoffs = 0,
      allowed = 0;
    s.hub.addLocal(
      { nodeId: 'native', owner: 'owner', token: 'fixture', agents: ['*'], capabilities: ['*'] },
      {
        advertisement: () => ({
          nodeId: 'native',
          providers: [],
          natives: ['adapter/native-fixture'],
          capabilities: [],
          warm: [],
          concurrency: 1,
        }),
        install: async () => {},
        close: async () => {},
        execute: async (_work, _signal, emit) => {
          handoffs++;
          const answer = await emit({ type: 'approval', data: { tool: 'local-fixture' } });
          if (answer?.decision === 'approve') allowed++;
          return { text: 'done', nativeState: {}, usage: null };
        },
      },
    );
    s.store.publish(
      'owner',
      makeBundle(agent({ engine: 'adapter/native-fixture', model: 'default' })),
    );
    const id = String(
      (
        await s.request('POST', '/v1/responses', {
          model: 'agent/test',
          input: 'native checkpoint',
          background: true,
        })
      ).json().id,
    );
    await waitFor(() => s.store.approvals(id).length === 1);
    const a = s.store.approvals(id)[0]!;
    if (mode === 'change-in-observer') {
      s.store.events.once('approval:' + a.id, () =>
        s.store.db
          .prepare(
            "UPDATE approvals SET payload=json_set(payload,'$.response.replaced',1) WHERE id=?",
          )
          .run(a.id),
      );
      await s.kernel.decide(principal, id, a.id, 'approve');
      await assert.rejects(s.kernel.wait(id, false, AbortSignal.timeout(5000)), {
        code: 'effect_outcome_unknown',
      });
      assert.equal(allowed, 0);
      assert.equal(handoffs, 1);
      return;
    }
    if (mode === 'cancel-locked') {
      const other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
      try {
        other.exec('BEGIN IMMEDIATE');
        const decision = s.request('POST', '/v1/runs/' + id + '/actions/' + a.id, {
          decision: 'approve',
        });
        await waitFor(() => s.store.approvalDecisions.has(id));
        const actionWrite = s.store.approval.bind(s.store);
        let unowned = 0;
        t.mock.method(s.store, 'approval', (...args: Parameters<typeof actionWrite>) => {
          if (other.isTransaction && !s.store.db.isTransaction) unowned++;
          return actionWrite(...args);
        });
        const stopped = s.kernel.cancel(principal, id);
        assert.equal((await decision).json().error.code, 'cancelled');
        const health = await fetch(base + '/health', { signal: AbortSignal.timeout(1500) });
        assert.equal(health.status, 200);
        await health.text();
        assert.equal(unowned, 0);
        assert.ok(other.isTransaction);
        other.exec('ROLLBACK');
        assert.equal((await stopped).status, 'interrupted');
        assert.equal(s.store.getApproval(a.id, 'owner').status, 'expired');
        assert.equal(allowed, 0);
        assert.equal(handoffs, 1);
      } finally {
        if (other.isTransaction) other.exec('ROLLBACK');
        other.close();
      }
      return;
    }
    let readable = false;
    intercept(
      t,
      s,
      (exec) => exec('COMMIT'),
      () => readable,
    );
    assert.equal(
      (await s.request('POST', '/v1/runs/' + id + '/actions/' + a.id, { decision: 'approve' }))
        .statusCode,
      409,
    );
    assert.equal(s.store.getApproval(a.id, 'owner').status, 'approved');
    // A straggling notification takes the same path as the native approval timeout.
    s.store.events.emit('approval:' + a.id, a);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(allowed, 0);
    if (cancel)
      assert.equal((await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode, 409);
    readable = true;
    await waitFor(() => !s.store.approvalDecisions.has(id));
    const done = await s.kernel.wait(id, false, AbortSignal.timeout(5000));
    // The opaque native turn already started; cancellation cannot assert its earlier effects were absent.
    assert.equal(done.status, cancel ? 'interrupted' : 'completed');
    assert.equal(allowed, cancel ? 0 : 1);
    assert.equal(handoffs, 1);
  });

test('two independent votes with identical public audit bytes cannot claim the same receipt', async (t) => {
  const f = await parkedFixture(t),
    { s, id } = f,
    a = f.a[0]!,
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  const prepare = (sql: string) => other.prepare(sql);
  const publications = new TerminalPublications({ db: other, prepare }, () => {}),
    fileWriter = new FileWriter(other);
  const attempts: string[] = [],
    coordinates: number[][] = [];
  const marker = (db: DatabaseSync) => {
    const row = db
      .prepare(
        `SELECT json_extract(a.payload,'$.decisionReceipt.attempt') AS attempt,e.id,e.time
      FROM approvals a JOIN events e ON e.id=json_extract(a.payload,'$.decisionReceipt.event') WHERE a.id=?`,
      )
      .get(a.id)!;
    attempts.push(String(row.attempt));
    coordinates.push([Number(row.id), Number(row.time)]);
  };
  try {
    const at = Date.now(),
      clock = t.mock.method(Date, 'now', () => at);
    const otherDecision = new ApprovalDecisions(
      { db: other, prepare, fileWriter, terminalPublications: publications },
      {
        insert: (run, spec) => {
          const row = other
            .prepare('INSERT INTO events(run_id,type,time,payload) VALUES(?,?,?,?)')
            .run(run, spec.type, at, JSON.stringify(spec.data));
          return { id: Number(row.lastInsertRowid), runId: run, time: at, ...spec };
        },
        publish: () => {},
      },
    );
    intercept(t, s, (exec) => {
      marker(s.store.db);
      exec('ROLLBACK');
      assert.equal(
        otherDecision.record(s.store.run(id), a, 'approve', {}, principal.name, () => {}),
        undefined,
      );
      marker(other);
    });
    assert.throws(() => f.approve(), { code: 'effect_outcome_unknown' });
    clock.mock.restore();
    await Promise.resolve();
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0], attempts[1]);
    assert.deepEqual(coordinates[0], coordinates[1]);
    assert.equal(s.store.history(id).filter((e) => e.type === 'approval.resolved').length, 1);
    assert.equal(f.observed.length, 0);
    assert.equal(f.effects(), 0);
    assert.equal(f.active(), 1);
  } finally {
    fileWriter.close();
    publications.close();
    other.close();
  }
});

test('distinct pending approvals remain actionable while sharing one SQLite writer', async (t) => {
  const f = await parkedFixture(t, 2),
    { s, id } = f,
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  try {
    other.exec('BEGIN IMMEDIATE');
    const approvals = f.a.map((a) => s.kernel.decide(principal, id, a.id, 'approve'));
    assert.ok(approvals.every((p) => p instanceof Promise));
    other.exec('ROLLBACK');
    await Promise.all(approvals);
    assert.equal((await s.kernel.wait(id, false, AbortSignal.timeout(5000))).status, 'completed');
    assert.equal(s.store.history(id).filter((e) => e.type === 'approval.resolved').length, 2);
    assert.equal(f.effects(), 2);
    assert.equal(f.observed.length, 1);
    assert.equal(s.driver.calls, 2);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  }
});
