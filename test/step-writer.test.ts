import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { capabilitySchema, type RunEvent } from '../src/core/contracts.js';
import { Fault, sha } from '../src/core/util.js';
import { invocationSchema } from '../src/gateway/protocol.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, principal, setup, waitFor } from './helpers.js';

const io = () =>
  Object.assign(new Error('fixture: lost commit acknowledgement'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });
async function fixture(t: TestContext) {
  const s = await setup(
    new FixtureModel((_a, messages) =>
      messages.some((m) => m.role === 'tool')
        ? { text: 'done' }
        : { calls: [{ id: 'only', name: 'produce', arguments: {} }] },
    ),
  );
  t.after(s.cleanup);
  const capability = capabilitySchema.parse({
    id: 'fixture/produce',
    version: '1',
    description: 'fixture output',
    placement: 'host-bound',
    nodeId: 'local',
    effect: 'write',
    inputSchema: { type: 'object' },
  });
  s.runtime.config.tools.push({
    reference: 'producer',
    capability,
    handler: { kind: 'read_directory', root: s.dir },
  });
  let executions = 0;
  s.runtime.handlers.set('producer', async () => {
    executions++;
    return {
      value: 'stored',
      artifacts: [
        { name: 'out', sha256: sha('proof'), content: Buffer.from('proof').toString('base64') },
      ],
    };
  });
  s.store.publish(
    'owner',
    makeBundle(
      agent({
        tools: [{ name: 'produce', capability, handler: { kind: 'node', reference: 'producer' } }],
      }),
    ),
  );
  const submit = () =>
    s.kernel.submit(principal, invocationSchema.parse({ agent: 'agent/test', input: 'fixture' }));
  return { s, submit, executions: () => executions };
}

for (const mode of [
  'committed',
  'rolled-back',
  'first-read-unavailable',
  'unreadable',
  'event-missing',
  'step-altered',
  'reference-missing',
  'foreign-step',
] as const)
  test('step commit evidence: ' + mode, async (t) => {
    const { s, submit, executions } = await fixture(t),
      db = s.store.db,
      exec = db.exec.bind(db),
      prepare = s.store.prepare.bind(s.store);
    let armed = false,
      acks = 0,
      reads = 0,
      attempts = 0;
    db.function('mark_completion', () => {
      armed = true;
      attempts++;
      return 1;
    });
    db.exec(
      "CREATE TEMP TRIGGER mark_completion AFTER INSERT ON main.events WHEN NEW.type='tool.completed' BEGIN SELECT mark_completion(); END",
    );
    t.mock.method(db, 'exec', (sql: string) => {
      if (armed && sql === 'COMMIT') {
        armed = false;
        exec(mode === 'rolled-back' ? 'ROLLBACK' : sql);
        acks++;
        if (mode === 'event-missing') exec("DELETE FROM events WHERE type='tool.completed'");
        if (mode === 'step-altered')
          exec("UPDATE steps SET payload=json_set(payload,'$.result.value','other evidence')");
        if (mode === 'reference-missing') exec('DELETE FROM files');
        if (mode === 'foreign-step')
          exec("UPDATE steps SET run_id='foreign',payload=json_set(payload,'$.runId','foreign')");
        throw io();
      }
      return exec(sql);
    });
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (acks && sql.startsWith('SELECT 1 AS confirmed FROM runs r')) {
        reads++;
        if (mode === 'unreadable' || (mode === 'first-read-unavailable' && reads === 1)) throw io();
      }
      return prepare(sql);
    });
    const run = submit(),
      published: string[] = [];
    if (mode === 'foreign-step')
      s.store.createRun({
        ...run,
        id: 'foreign',
        owner: 'foreign-owner',
        artifactIds: [],
        output: [],
      });
    s.store.events.on(run.id, (e: RunEvent) => published.push(e.type));
    const final = await s.kernel.wait(run.id),
      step = s.store.steps(run.id)[0];
    assert.equal(executions(), 1);
    assert.equal(attempts, 1);
    assert.equal(acks, 1);
    assert.equal(db.isTransaction, false);
    const history = s.store.history(run.id).map((e) => e.type);
    assert.equal(
      history.filter((e) => e === 'tool.completed').length,
      ['rolled-back', 'event-missing'].includes(mode) ? 0 : 1,
    );
    assert.ok(!history.includes('tool.failed'));
    assert.equal(
      published.filter((e) => e === 'tool.completed').length,
      mode === 'committed' ? 1 : 0,
    );
    assert.equal(final.artifactIds.length, mode === 'rolled-back' ? 0 : 1);
    assert.equal(
      prepare('SELECT count(*) AS n FROM files').get()!.n,
      mode === 'reference-missing' ? 0 : 1,
    );
    if (mode === 'foreign-step') {
      assert.equal(final.status, 'failed');
      assert.equal(final.error?.code, 'step_scope_mismatch');
      assert.ok(!step);
      const foreign = prepare("SELECT payload FROM steps WHERE run_id='foreign'").get()!;
      assert.equal(JSON.parse(String(foreign.payload)).status, 'completed');
      return;
    }
    assert.ok(step);
    if (mode === 'committed') {
      assert.equal(final.status, 'completed');
      assert.equal(step.status, 'completed');
      assert.equal(reads, 1);
    } else if (mode === 'first-read-unavailable') {
      assert.equal(final.status, 'interrupted');
      assert.equal(step.status, 'completed');
      assert.equal(reads, 2);
      s.kernel.resume(principal, run.id);
      assert.equal((await s.kernel.wait(run.id)).status, 'completed');
      assert.equal(executions(), 1);
    } else {
      assert.equal(final.status, 'interrupted');
      assert.equal(step.status, 'uncertain');
      assert.throws(() => s.kernel.resume(principal, run.id), { code: 'reconciliation_required' });
    }
    if (mode === 'rolled-back') assert.equal(step.result, undefined);
    else if (mode === 'step-altered') assert.equal(step.result?.value, 'other evidence');
    else assert.ok(step.result);
  });

test('loss of both the step and terminal acknowledgements preserves evidence and delivers one interrupted run', async (t) => {
  const { s, submit, executions } = await fixture(t),
    db = s.store.db,
    exec = db.exec.bind(db),
    prepare = s.store.prepare.bind(s.store);
  let armed = '',
    stepLost = false,
    terminalLost = false;
  db.function('mark_two', (type) => {
    armed = String(type);
    return 1;
  });
  db.exec(
    "CREATE TEMP TRIGGER mark_two AFTER INSERT ON main.events WHEN NEW.type IN ('tool.completed','response.incomplete') BEGIN SELECT mark_two(NEW.type); END",
  );
  t.mock.method(db, 'exec', (sql: string) => {
    exec(sql);
    if (armed && sql === 'COMMIT') {
      if (armed === 'tool.completed') stepLost = true;
      else terminalLost = true;
      armed = '';
      throw io();
    }
  });
  t.mock.method(s.store, 'prepare', (sql: string) => {
    if (stepLost && sql.startsWith('SELECT 1 AS confirmed FROM runs r')) throw io();
    return prepare(sql);
  });
  const run = submit(),
    events: string[] = [];
  s.store.events.on(run.id, (e: RunEvent) => events.push(e.type));
  const saved = await s.kernel.wait(run.id, false, AbortSignal.timeout(20_000));
  assert.ok(stepLost && terminalLost);
  assert.equal(saved.status, 'interrupted');
  assert.equal(executions(), 1);
  const [step] = s.store.steps(run.id);
  assert.equal(step?.status, 'uncertain');
  assert.ok(step?.result);
  assert.equal(saved.artifactIds.length, 1);
  assert.equal(events.filter((e) => e === 'response.incomplete').length, 1);
  assert.ok(!events.includes('tool.completed'));
  assert.ok(!events.includes('tool.failed'));
  assert.throws(() => s.kernel.resume(principal, run.id), { code: 'reconciliation_required' });
});

for (const mode of ['complete', 'cancel', 'shutdown'] as const)
  test(
    'completed tool waits cooperatively while the external writer is still held: ' + mode,
    async (t) => {
      const { s, submit, executions } = await fixture(t),
        base = await s.listen(),
        other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
      const checkpoint = s.store.checkpointStep.bind(s.store);
      let pending = false;
      t.mock.method(s.store, 'checkpointStep', (...args: Parameters<typeof checkpoint>) => {
        other.exec('BEGIN IMMEDIATE');
        const p = checkpoint(...args);
        pending = p instanceof Promise;
        return p;
      });
      const run = submit();
      try {
        await waitFor(() => pending);
        const h = await fetch(base + '/health');
        assert.equal(h.status, 200);
        await h.text();
        assert.ok(other.isTransaction);
        assert.equal(s.store.db.isTransaction, false);
        assert.equal(s.store.steps(run.id)[0]!.status, 'running');
        assert.deepEqual(s.store.run(run.id).artifactIds, []);
        assert.equal(s.store.prepare('SELECT count(*) AS n FROM files').get()!.n, 1);
        assert.ok(!s.store.history(run.id).some((e) => e.type === 'tool.completed'));
        if (mode === 'shutdown') {
          await s.kernel.close();
          assert.ok(other.isTransaction);
          assert.equal(s.store.steps(run.id)[0]!.status, 'running');
          other.exec('ROLLBACK');
          s.store.recover();
          assert.equal(s.store.steps(run.id)[0]!.status, 'uncertain');
          assert.equal(s.store.run(run.id).status, 'interrupted');
        } else {
          const done =
            mode === 'cancel' ? s.kernel.cancel(principal, run.id) : s.kernel.wait(run.id);
          other.exec('ROLLBACK');
          const saved = await done;
          assert.equal(saved.status, mode === 'cancel' ? 'cancelled' : 'completed');
          assert.equal(saved.artifactIds.length, 1);
          assert.equal(s.store.steps(run.id)[0]!.status, 'completed');
          assert.equal(
            s.store.history(run.id).filter((e) => e.type === 'tool.completed').length,
            1,
          );
        }
        assert.equal(executions(), 1);
      } finally {
        if (other.isTransaction) other.exec('ROLLBACK');
        other.close();
      }
    },
  );

test('tool failure evidence also yields under a writer lock without replaying the work', async (t) => {
  const { s, submit } = await fixture(t),
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite')),
    base = await s.listen();
  let calls = 0,
    queued = false;
  s.runtime.handlers.set('producer', async () => {
    calls++;
    other.exec('BEGIN IMMEDIATE');
    throw new Fault('execution_failed', 'fixture', 500, true);
  });
  const save = s.store.failToolStep.bind(s.store);
  t.mock.method(s.store, 'failToolStep', (...args: Parameters<typeof save>) => {
    const p = save(...args);
    queued = p instanceof Promise;
    return p;
  });
  try {
    const run = submit();
    await waitFor(() => queued);
    const health = await fetch(base + '/health');
    assert.equal(health.status, 200);
    await health.text();
    assert.ok(other.isTransaction);
    assert.equal(s.store.steps(run.id)[0]!.status, 'running');
    other.exec('ROLLBACK');
    assert.equal((await s.kernel.wait(run.id)).status, 'interrupted');
    assert.equal(calls, 1);
    assert.equal(s.store.steps(run.id)[0]!.status, 'uncertain');
    assert.equal(s.store.history(run.id).filter((e) => e.type === 'tool.failed').length, 1);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  }
});
