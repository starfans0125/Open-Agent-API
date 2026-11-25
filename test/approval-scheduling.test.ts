import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { capabilitySchema, type ToolBinding, type RunEvent } from '../src/core/contracts.js';
import { makeBundle } from '../src/lang/bundle.js';
import { invocationSchema } from '../src/gateway/protocol.js';
import { createGateway } from '../src/gateway/server.js';
import { WorkerRuntime, type LocalHandler } from '../src/fabric/worker.js';
import { Store } from '../src/store/store.js';
import { Fault, sleep } from '../src/core/util.js';
import { ApprovalSuspension } from '../src/core/suspension.js';
import { executeGraph, parseGraph } from '../src/lang/graph.js';
import { setup, FixtureModel, agent, principal, token, waitFor } from './helpers.js';

type Fixture = Awaited<ReturnType<typeof setup>>;
const submit = (s: Fixture, id = 'agent/review', input = 'review') =>
  s.kernel.submit(principal, invocationSchema.parse({ agent: id, input, background: true }));
async function parked(s: Fixture, id: string) {
  await waitFor(() => s.store.run(id).checkpoint.suspension?.kind === 'approval');
}
function installTool(
  s: Fixture,
  name: string,
  approved: boolean,
  handler: LocalHandler,
  revision?: { id: string; version: string },
): ToolBinding {
  const capability = capabilitySchema.parse({
    id: revision?.id ?? `fixture/${name}`,
    version: revision?.version ?? '1',
    description: 'Local controlled approval fixture',
    placement: 'host-bound',
    nodeId: 'local',
    effect: approved ? 'write' : 'read',
    requiresApproval: approved,
    inputSchema: { type: 'object' },
  });
  s.runtime.config.tools.push({
    reference: name,
    capability,
    handler: { kind: 'read_directory', root: s.dir },
  });
  s.runtime.handlers.set(name, handler);
  return { name, capability, handler: { kind: 'node', reference: name } };
}
const basicModel = () =>
  new FixtureModel((a, messages) =>
    a.id === 'agent/quick' || messages.some((m) => m.role === 'tool')
      ? { text: 'done' }
      : { calls: [{ id: 'guard', name: 'guarded', arguments: {} }] },
  );

test('failed queued cancellation preserves its place and can still run once or be cancelled again', async () => {
  const gate = Promise.withResolvers<void>();
  const inputs: string[] = [];
  const s = await setup(
    new FixtureModel(async (_a, m) => {
      inputs.push(m.at(-1)!.content);
      await gate.promise;
      return { text: 'done' };
    }),
    { maxActiveRuns: 1 },
  );
  try {
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review' })));
    const first = submit(s, undefined, 'hold');
    await waitFor(() => s.driver.calls === 1);
    const keep = submit(s, undefined, 'keep'),
      retry = submit(s, undefined, 'retry');
    s.store.db.exec(
      "CREATE TEMP TRIGGER fail_cancel BEFORE INSERT ON events WHEN NEW.type='response.cancelled' BEGIN SELECT RAISE(ABORT,'cancel unavailable'); END",
    );
    for (const r of [keep, retry])
      await assert.rejects(s.kernel.cancel(principal, r.id), /cancel unavailable/);
    assert.equal(s.kernel.stats().queued, 2);
    assert.deepEqual(
      [keep, retry].map((r) => s.store.run(r.id).status),
      ['queued', 'queued'],
    );
    s.store.db.exec('DROP TRIGGER fail_cancel');
    assert.equal((await s.kernel.cancel(principal, retry.id)).status, 'cancelled');
    gate.resolve();
    for (const r of [first, keep]) assert.equal((await s.kernel.wait(r.id)).status, 'completed');
    assert.deepEqual(inputs, ['hold', 'keep']);
  } finally {
    gate.resolve();
    await s.cleanup();
  }
});

test('a failed approval opening creates neither a visible action nor a dispatch', async () => {
  const s = await setup(basicModel());
  let writes = 0;
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    s.store.db.exec(
      "CREATE TEMP TRIGGER fail_open BEFORE INSERT ON events WHEN NEW.type='run.requires_action' BEGIN SELECT RAISE(ABORT,'open unavailable'); END",
    );
    const r = submit(s);
    assert.equal((await s.kernel.wait(r.id)).status, 'failed');
    assert.deepEqual(s.store.approvals(r.id), []);
    assert.equal(s.store.history(r.id).filter((e) => e.type === 'run.requires_action').length, 0);
    assert.equal(writes, 0);
  } finally {
    await s.cleanup();
  }
});

test('a parked cancellation expires all approvals only when its terminal checkpoint commits', async () => {
  const s = await setup(basicModel(), { approvalTimeoutMs: 5000 });
  let writes = 0;
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    const run = submit(s);
    await parked(s, run.id);
    await waitFor(() => s.kernel.stats().executing === 0);
    const action = s.store.approvals(run.id)[0]!;
    const notices: string[] = [];
    s.store.events.on('approval:' + action.id, () => notices.push(s.store.run(run.id).status));
    s.store.db.exec(
      "CREATE TEMP TRIGGER fail_cancel BEFORE INSERT ON events WHEN NEW.type='response.cancelled' BEGIN SELECT RAISE(ABORT,'cancel unavailable'); END",
    );
    await assert.rejects(s.kernel.cancel(principal, run.id), /cancel unavailable/);
    assert.equal(s.store.getApproval(action.id, run.owner).status, 'pending');
    assert.equal(s.store.run(run.id).status, 'requires_action');
    assert.equal(s.kernel.stats().parked, 1);
    assert.deepEqual(notices, []);
    s.store.db.exec('DROP TRIGGER fail_cancel');
    assert.equal((await s.kernel.cancel(principal, run.id)).status, 'cancelled');
    assert.deepEqual(notices, ['cancelled']);
    assert.equal(s.store.getApproval(action.id, run.owner).status, 'expired');
    assert.equal(writes, 0);
  } finally {
    await s.cleanup();
  }
});

test('unconfirmed parked cancellation publishes its original expiry and releases usage only after readback', async (t) => {
  const s = await setup(basicModel(), { maxActiveRuns: 1, approvalTimeoutMs: 60_000 });
  let writes = 0;
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    const run = submit(s);
    await parked(s, run.id);
    await waitFor(() => s.kernel.stats().executing === 0);
    const action = s.store.approvals(run.id)[0]!,
      notices: string[] = [];
    // SQLite preserves valid historical numeric spelling when patching only the status.
    s.store
      .prepare(
        "UPDATE approvals SET payload=json_set(payload,'$.detail.fixture_number',json('1.00')) WHERE id=?",
      )
      .run(action.id);
    s.store.events.on('approval:' + action.id, () => notices.push(s.store.run(run.id).status));
    const exec = s.store.db.exec.bind(s.store.db),
      prepare = s.store.prepare.bind(s.store);
    let armed = false,
      lost = false,
      readable = false;
    s.store.db.function('mark_cancel', () => {
      armed = true;
      return 1;
    });
    s.store.db.exec(
      "CREATE TEMP TRIGGER mark_cancel AFTER INSERT ON main.events WHEN NEW.type='response.cancelled' BEGIN SELECT mark_cancel(); END",
    );
    const fault = () =>
      Object.assign(new Error('fixture ack unavailable'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 10,
      });
    t.mock.method(s.store.db, 'exec', (sql: string) => {
      exec(sql);
      if (armed && sql === 'COMMIT') {
        armed = false;
        lost = true;
        throw fault();
      }
    });
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (lost && !readable && sql.startsWith('SELECT 1 AS terminal_confirmed')) throw fault();
      return prepare(sql);
    });
    await assert.rejects(s.kernel.cancel(principal, run.id), {
      code: 'effect_outcome_unknown',
      runId: run.id,
    });
    assert.deepEqual(notices, []);
    assert.equal(s.kernel.stats().parked, 1);
    assert.equal(s.store.getApproval(action.id, run.owner).status, 'expired');
    readable = true;
    await waitFor(() => s.kernel.stats().parked === 0);
    assert.deepEqual(notices, ['cancelled']);
    assert.equal(writes, 0);
    assert.equal((await s.kernel.wait(run.id)).status, 'cancelled');
    assert.equal(s.store.history(run.id).filter((e) => e.type === 'response.cancelled').length, 1);
  } finally {
    await s.cleanup();
  }
});

for (const restart of [false, true])
  test(`a committed approval survives a failed scheduling write (restart=${restart})`, async () => {
    const s = await setup(basicModel(), { maxActiveRuns: 1, approvalTimeoutMs: 10000 });
    let next: Awaited<ReturnType<typeof createGateway>> | undefined;
    let writes = 0;
    try {
      const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
      s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
      const run = submit(s);
      await parked(s, run.id);
      await waitFor(() => s.kernel.stats().executing === 0);
      const a = s.store.approvals(run.id)[0]!;
      s.store.db.exec(
        "CREATE TEMP TRIGGER fail_wake BEFORE UPDATE OF status ON runs WHEN NEW.status='queued' BEGIN SELECT RAISE(ABORT,'wake unavailable'); END",
      );
      s.kernel.decide(principal, run.id, a.id, 'approve');
      assert.equal(s.store.getApproval(a.id, run.owner).status, 'approved');
      assert.equal(s.store.run(run.id).status, 'requires_action');
      assert.equal(writes, 0);
      if (restart) {
        await s.app.close();
        next = await createGateway(
          s.config,
          new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', s.driver]])),
        );
        await next.listen();
      } else s.store.db.exec('DROP TRIGGER fail_wake');
      const g = next ?? s;
      await waitFor(() => g.store.run(run.id).status === 'completed', 6000);
      assert.equal(writes, 1);
      assert.equal(s.driver.calls, 2);
      assert.equal(g.store.history(run.id).filter((e) => e.type === 'approval.resolved').length, 1);
    } finally {
      await next?.app.close();
      await s.cleanup();
    }
  });

test('a parked kernel approval releases the only run slot without repeating its model turn', async () => {
  const s = await setup(basicModel(), { maxActiveRuns: 1, approvalTimeoutMs: 5000 });
  let writes = 0;
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/quick' })));
    const review = submit(s);
    await parked(s, review.id);
    const checkpoint = s.store.run(review.id).checkpoint;
    assert.equal(checkpoint.phase, 'tools');
    const quick = submit(s, 'agent/quick', 'quick');
    assert.equal((await s.kernel.wait(quick.id)).status, 'completed');
    assert.equal(s.store.run(review.id).status, 'requires_action');
    assert.equal(s.driver.calls, 2);
    assert.equal(writes, 0);
    const approval = s.store.approvals(review.id)[0]!;
    s.kernel.decide(principal, review.id, approval.id, 'approve');
    assert.equal((await s.kernel.wait(review.id)).status, 'completed');
    assert.equal(s.driver.calls, 3);
    assert.equal(writes, 1);
    assert.equal(s.store.approvals(review.id).length, 1);
    assert.equal(s.store.run(review.id).checkpoint.deadlineAt, checkpoint.deadlineAt);
  } finally {
    await s.cleanup();
  }
});

test('readmission confirms its own start event and retains output and the approved step', async (t) => {
  const s = await setup(
    new FixtureModel((_agent, m) =>
      m.some((x) => x.role === 'tool')
        ? { text: 'done' }
        : { text: 'before approval', calls: [{ id: 'guard', name: 'guarded', arguments: {} }] },
    ),
    { maxActiveRuns: 1, approvalTimeoutMs: 120_000 },
  );
  try {
    let writes = 0,
      armed = false,
      lost = false;
    const tool = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [tool] })));
    const run = submit(s);
    await parked(s, run.id);
    await waitFor(() => s.kernel.stats().executing === 0);
    const due = s.store.run(run.id).checkpoint.deadlineAt;
    const db = s.store.db,
      exec = db.exec.bind(db);
    db.function('second_start', () => {
      armed = true;
      return 1;
    });
    db.exec(
      "CREATE TEMP TRIGGER second_start AFTER INSERT ON events WHEN NEW.type='response.in_progress' BEGIN SELECT second_start(); END",
    );
    t.mock.method(db, 'exec', (sql: string) => {
      exec(sql);
      if (sql === 'COMMIT' && armed && !lost) {
        lost = true;
        armed = false;
        throw Object.assign(Error('start acknowledgement lost'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      }
    });
    s.kernel.decide(principal, run.id, s.store.approvals(run.id)[0]!.id, 'approve');
    const done = await s.kernel.wait(run.id, false, AbortSignal.timeout(15_000));
    assert.equal(done.status, 'completed');
    assert.equal(lost, true);
    assert.equal(writes, 1);
    assert.equal(s.driver.calls, 2);
    assert.equal(done.checkpoint.deadlineAt, due);
    assert.equal(done.checkpoint.suspension, undefined);
    const starts = s.store.history(run.id).filter((e) => e.type === 'response.in_progress');
    assert.equal(starts.length, 2);
    assert.ok(starts[1]!.id > starts[0]!.id);
    const second = starts[1]!.data.response as {
      output: { content: { text: string }[] }[];
      usage: { total_tokens: number };
    };
    assert.equal(second.output[0]?.content[0]?.text, 'before approval');
    assert.equal(second.usage.total_tokens, 15);
  } finally {
    await s.cleanup();
  }
});

test('parking waits for already running parallel tools before lending the run slot', async () => {
  const gate = Promise.withResolvers<void>();
  let slowCalls = 0,
    writes = 0;
  const s = await setup(
    new FixtureModel((a, m) =>
      a.id === 'agent/quick' || m.some((x) => x.role === 'tool')
        ? { text: 'done' }
        : {
            calls: [
              { id: 'guard', name: 'guarded', arguments: {} },
              { id: 'slow', name: 'slow', arguments: {} },
            ],
          },
    ),
    { maxActiveRuns: 1, approvalTimeoutMs: 5000 },
  );
  try {
    const guarded = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    const slow = installTool(s, 'slow', false, async () => {
      slowCalls++;
      await gate.promise;
      return { value: 'confirmed' };
    });
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [guarded, slow] })));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/quick' })));
    const review = submit(s);
    await waitFor(() => slowCalls === 1 && s.store.approvals(review.id).length === 1);
    const quick = submit(s, 'agent/quick');
    await sleep(35);
    assert.equal(s.store.run(quick.id).status, 'queued');
    assert.equal(s.store.run(review.id).checkpoint.suspension, undefined);
    gate.resolve();
    await parked(s, review.id);
    assert.equal((await s.kernel.wait(quick.id)).status, 'completed');
    s.kernel.decide(principal, review.id, s.store.approvals(review.id)[0]!.id, 'approve');
    assert.equal((await s.kernel.wait(review.id)).status, 'completed');
    assert.equal(slowCalls, 1);
    assert.equal(writes, 1);
  } finally {
    gate.resolve();
    await s.cleanup();
  }
});

test('an already running sibling persists its result after a peer opening becomes readable, without replay', async (t) => {
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>(),
    returned = Promise.withResolvers<void>();
  let reads = 0,
    writes = 0;
  const s = await setup(
    new FixtureModel((_a, m) =>
      m.some((x) => x.role === 'tool')
        ? { text: 'done' }
        : {
            calls: [
              { id: 'slow', name: 'slow', arguments: {} },
              { id: 'guard', name: 'guarded', arguments: {} },
            ],
          },
    ),
    { maxActiveRuns: 1, approvalTimeoutMs: 60000 },
  );
  try {
    const slow = installTool(s, 'slow', false, async () => {
      reads++;
      started.resolve();
      await finish.promise;
      returned.resolve();
      return { value: 'already produced' };
    });
    const guarded = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [slow, guarded] })));
    const open = s.store.registrations.open.bind(s.store.registrations);
    t.mock.method(s.store.registrations, 'open', (...args: Parameters<typeof open>) =>
      started.promise.then(() => open(...args)),
    );
    const db = s.store.db,
      exec = db.exec.bind(db),
      prepare = s.store.prepare.bind(s.store);
    let armed = false,
      lost = false,
      readable = false;
    const io = () =>
      Object.assign(Error('fixture: peer opening unknown'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 10,
      });
    db.function('sibling_wait', () => {
      if (!lost) armed = true;
      return 1;
    });
    db.exec(
      "CREATE TEMP TRIGGER sibling_wait AFTER INSERT ON events WHEN NEW.type='run.requires_action' BEGIN SELECT sibling_wait(); END",
    );
    t.mock.method(db, 'exec', (sql: string) => {
      exec(sql);
      if (armed && sql === 'COMMIT') {
        armed = false;
        lost = true;
        throw io();
      }
    });
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (lost && !readable && sql.startsWith('SELECT 1 AS opening_confirmed')) throw io();
      return prepare(sql);
    });
    const run = submit(s);
    await waitFor(() => lost);
    finish.resolve();
    await returned.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(s.store.steps(run.id).find((x) => x.name === 'slow')?.status, 'running');
    assert.deepEqual([reads, writes], [1, 0]);
    readable = true;
    await parked(s, run.id);
    assert.equal(
      s.store.steps(run.id).find((x) => x.name === 'slow')?.result?.value,
      'already produced',
    );
    await s.kernel.decide(principal, run.id, s.store.approvals(run.id)[0]!.id, 'approve');
    assert.equal(
      (await s.kernel.wait(run.id, false, AbortSignal.timeout(6000))).status,
      'completed',
    );
    assert.deepEqual([reads, writes, s.driver.calls], [1, 1, 2]);
  } finally {
    started.resolve();
    finish.resolve();
    await s.cleanup();
  }
});

test('independent graph branches keep making progress around approval waits and reuse confirmed steps', async () => {
  const counts = { guarded: 0, read: 0 };
  const s = await setup(
    new FixtureModel((_a, messages) =>
      messages.some((m) => m.role === 'tool')
        ? { text: messages.find((m) => m.role === 'tool')!.content }
        : {
            calls: [
              {
                id: 'graph',
                name: 'execute_graph',
                arguments: {
                  steps: [
                    { id: 'a', tool: 'guarded', arguments: {} },
                    { id: 'b', tool: 'read', arguments: { label: 'b' } },
                    { id: 'c', tool: 'read', arguments: { from: { $ref: 'b#/value' } } },
                  ],
                },
              },
            ],
          },
    ),
    { maxActiveRuns: 1, approvalTimeoutMs: 5000 },
  );
  try {
    const guarded = installTool(s, 'guarded', true, async () => {
      counts.guarded++;
      return { value: { value: 'a' } };
    });
    const read = installTool(s, 'read', false, async (args) => {
      counts.read++;
      return { value: { value: args.label ?? args.from } };
    });
    s.store.publish(
      'owner',
      makeBundle(
        agent({ id: 'agent/review', tools: [guarded, read], limits: { toolConcurrency: 2 } }),
      ),
    );
    const run = submit(s);
    await parked(s, run.id);
    assert.deepEqual(counts, { guarded: 0, read: 2 });
    assert.equal(s.store.steps(run.id).filter((step) => step.status === 'completed').length, 2);
    s.kernel.decide(principal, run.id, s.store.approvals(run.id)[0]!.id, 'approve');
    const result = await s.kernel.wait(run.id);
    assert.equal(result.status, 'completed');
    assert.deepEqual(JSON.parse(result.output.at(-1)!.text), {
      a: { value: 'a' },
      b: { value: 'b' },
      c: { value: 'b' },
    });
    assert.deepEqual(counts, { guarded: 1, read: 2 });
    assert.equal(s.driver.calls, 2);
  } finally {
    await s.cleanup();
  }
});

test('partial approvals do not create duplicate approvals, repeat writes, or spin on an old decision', async () => {
  let writes = 0;
  const s = await setup(
    new FixtureModel((_a, m) =>
      m.some((x) => x.role === 'tool')
        ? { text: 'done' }
        : {
            calls: [
              { id: 'a', name: 'guarded', arguments: { label: 'a' } },
              { id: 'b', name: 'guarded', arguments: { label: 'b' } },
            ],
          },
    ),
    { maxActiveRuns: 1, approvalTimeoutMs: 5000 },
  );
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    const run = submit(s);
    await parked(s, run.id);
    const actions = s.store.approvals(run.id);
    assert.equal(actions.length, 2);
    s.kernel.decide(principal, run.id, actions[0]!.id, 'approve');
    await waitFor(
      () => writes === 1 && s.store.run(run.id).checkpoint.suspension?.approvalIds.length === 1,
    );
    const eventCount = s.store.history(run.id).length;
    await sleep(40);
    assert.equal(s.store.history(run.id).length, eventCount);
    assert.equal(s.store.approvals(run.id).length, 2);
    assert.equal(s.driver.calls, 1);
    s.kernel.decide(principal, run.id, actions[1]!.id, 'approve');
    assert.equal((await s.kernel.wait(run.id)).status, 'completed');
    assert.equal(writes, 2);
  } finally {
    await s.cleanup();
  }
});

for (const reopen of [false, true]) {
  test(`one approval cannot dispatch a second identical write (reopen=${reopen})`, async () => {
    const args = { target: 'approved.txt', text: 'one write\n' };
    const model = new FixtureModel(() => ({
      calls: ['first', 'second'].map((id) => ({ id, name: 'guarded', arguments: { ...args } })),
    }));
    const s = await setup(model, { maxActiveRuns: 1, approvalTimeoutMs: 60_000 });
    let replacement: Awaited<ReturnType<typeof createGateway>> | undefined;
    try {
      const target = path.join(s.dir, 'approved.txt');
      const binding = installTool(s, 'guarded', true, async (input) => {
        assert.deepEqual(input, args);
        await appendFile(target, args.text, { mode: 0o600 });
        return { value: 'recorded' };
      });
      s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
      const run = submit(s);
      await parked(s, run.id);
      const actions = s.store.approvals(run.id);
      assert.equal(actions.length, 2);
      const [first, second] = [actions[0]!, actions[1]!];
      assert.deepEqual(first.detail, second.detail);
      assert.notEqual(first.stepId, second.stepId);
      assert.notEqual(first.id, second.id);
      await assert.rejects(readFile(target), { code: 'ENOENT' });
      s.kernel.decide(principal, run.id, first.id, 'approve');
      await waitFor(
        () =>
          s.store.run(run.id).checkpoint.suspension?.approvalIds.length === 1 &&
          s.store
            .steps(run.id)
            .some((step) => step.id === first.stepId && step.status === 'completed'),
      );
      assert.equal(await readFile(target, 'utf8'), args.text);

      if (reopen) {
        await s.app.close();
        replacement = await createGateway(
          s.config,
          new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', model]])),
        );
        assert.equal(replacement.store.run(run.id).status, 'interrupted');
        assert.equal(replacement.store.getApproval(second.id, 'owner').status, 'expired');
        replacement.kernel.resume(principal, run.id);
        await waitFor(
          () => replacement!.store.run(run.id).checkpoint.suspension?.kind === 'approval',
        );
      }
      const current = replacement ?? s;
      const pending = current.store.approvals(run.id).filter((a) => a.status === 'pending');
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.stepId, second.stepId);
      if (reopen) assert.notEqual(pending[0]!.id, second.id);
      assert.throws(() => current.kernel.decide(principal, run.id, first.id, 'approve'), {
        code: 'stale_approval',
      });
      current.kernel.decide(principal, run.id, pending[0]!.id, 'deny');
      const final = await current.kernel.wait(run.id);
      assert.equal(final.status, 'failed');
      assert.equal(final.error?.code, 'permission_denied');
      assert.equal(await readFile(target, 'utf8'), args.text);
      assert.equal(
        current.store
          .steps(run.id)
          .filter((step) => step.status === 'completed' && step.name === 'guarded').length,
        1,
      );
      assert.equal(model.calls, 1);
    } finally {
      await replacement?.app.close();
      await s.cleanup();
    }
  });
}

test('an accepted caller intent replay retrieves the original run after reopening without a second authorized write', async () => {
  const model = basicModel();
  const s = await setup(model, { approvalTimeoutMs: 60_000 });
  let replacement: Awaited<ReturnType<typeof createGateway>> | undefined;
  try {
    const target = path.join(s.dir, 'idempotency-side-effect.txt');
    const binding = installTool(s, 'guarded', true, async () => {
      await appendFile(target, 'write\n', { mode: 0o600 });
      return { value: 'recorded' };
    });
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    const body = { model: 'agent/review', input: 'identical request', background: true };
    const headers = (key: string) => ({ authorization: `Bearer ${token}`, 'idempotency-key': key });
    const send = (g: Pick<Fixture, 'app'>, key: string) =>
      g.app.inject({ method: 'POST', url: '/v1/responses', headers: headers(key), payload: body });
    const lost = await send(s, 'logical-intent-1');
    assert.ok(lost.statusCode < 300, lost.body);
    // The client discards the accepted response. The fixture keeps it only to check readback.
    const first = lost.json().id;
    const retried = await send(s, 'logical-intent-1');
    assert.equal(retried.json().id, first);
    await parked(s, first);
    s.kernel.decide(principal, first, s.store.approvals(first)[0]!.id, 'approve');
    assert.equal((await s.kernel.wait(first)).status, 'completed');
    assert.equal(await readFile(target, 'utf8'), 'write\n');
    await s.app.close();
    replacement = await createGateway(
      s.config,
      new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', model]])),
    );
    const recovered = await send(replacement, 'logical-intent-1');
    assert.equal(recovered.json().id, first);
    assert.equal(await readFile(target, 'utf8'), 'write\n');
    const newIntent = await send(replacement, 'logical-intent-2');
    const second = newIntent.json().id;
    assert.notEqual(second, first);
    const current = replacement;
    await waitFor(() => current.store.run(second).checkpoint.suspension?.kind === 'approval');
    current.kernel.decide(principal, second, current.store.approvals(second)[0]!.id, 'approve');
    assert.equal((await current.kernel.wait(second)).status, 'completed');
    assert.equal(await readFile(target, 'utf8'), 'write\nwrite\n');
  } finally {
    await replacement?.app.close();
    await s.cleanup();
  }
});

test('publication changes cannot move an older decision onto the new capability version', async () => {
  const executions: string[] = [];
  const s = await setup(
    new FixtureModel((a, messages) =>
      messages.some((m) => m.role === 'tool')
        ? { text: 'done' }
        : { calls: [{ id: 'write', name: a.tools[0]!.name, arguments: {} }] },
    ),
    { approvalTimeoutMs: 60_000 },
  );
  try {
    const v1 = installTool(s, 'guard_v1', true, async () => ({ value: executions.push('v1') }), {
      id: 'fixture/write',
      version: '1',
    });
    const v2 = installTool(s, 'guard_v2', true, async () => ({ value: executions.push('v2') }), {
      id: 'fixture/write',
      version: '2',
    });
    const v1Bundle = makeBundle(agent({ id: 'agent/review', tools: [v1] }));
    const v2Bundle = makeBundle(agent({ id: 'agent/review', tools: [v2] }));
    s.store.publish('owner', v1Bundle);
    const first = submit(s);
    await parked(s, first.id);
    const original = s.store.approvals(first.id)[0]!;
    assert.equal(original.detail.capability, v1.capability.id);
    assert.equal(original.detail.version, '1');
    s.store.publish('owner', v2Bundle);
    const second = submit(s);
    await parked(s, second.id);
    const revised = s.store.approvals(second.id)[0]!;
    assert.equal(revised.detail.capability, v2.capability.id);
    assert.equal(revised.detail.version, '2');
    assert.throws(() => s.kernel.decide(principal, second.id, original.id, 'approve'), {
      code: 'stale_approval',
    });
    s.kernel.decide(principal, first.id, original.id, 'approve');
    assert.equal((await s.kernel.wait(first.id)).status, 'completed');
    assert.deepEqual(executions, ['v1']);
    assert.equal(s.store.getApproval(revised.id, 'owner').status, 'pending');
    s.kernel.decide(principal, second.id, revised.id, 'deny');
    assert.equal((await s.kernel.wait(second.id)).error?.code, 'permission_denied');
    assert.deepEqual(executions, ['v1']);
  } finally {
    await s.cleanup();
  }
});

test('approval decisions arriving before the parking checkpoint are not lost', async () => {
  let writes = 0;
  const s = await setup(basicModel(), { maxActiveRuns: 1 });
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    const run = submit(s);
    s.store.events.on(run.id, (event: RunEvent) => {
      if (event.type === 'run.requires_action')
        s.kernel.decide(principal, run.id, s.store.approvals(run.id)[0]!.id, 'approve');
    });
    assert.equal((await s.kernel.wait(run.id)).status, 'completed');
    assert.equal(writes, 1);
    assert.equal(s.store.approvals(run.id).length, 1);
  } finally {
    await s.cleanup();
  }
});

test('parked cancellations and denials expire remaining approvals without dispatching tools', async (t) => {
  for (const decision of ['cancel', 'deny'] as const) {
    let writes = 0;
    const s = await setup(basicModel(), { maxActiveRuns: 1, approvalTimeoutMs: 60_000 });
    try {
      const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
      s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
      const run = submit(s);
      await parked(s, run.id);
      const action = s.store.approvals(run.id)[0]!;
      if (decision === 'cancel') await s.kernel.cancel(principal, run.id);
      else s.kernel.decide(principal, run.id, action.id, 'deny');
      const final = await s.kernel.wait(run.id);
      assert.equal(final.status, decision === 'cancel' ? 'cancelled' : 'failed');
      assert.equal(writes, 0);
      assert.throws(
        () => s.kernel.decide(principal, run.id, action.id, 'approve'),
        /no longer pending/,
      );
      // Replay the parked timer's wake after expiry, even if its cancellation raced an already queued callback.
      const scheduler = (
        s.kernel as unknown as { admission: { scheduleParked(id: string): boolean; pump(): void } }
      ).admission;
      const now = t.mock.method(Date, 'now', () => action.expiresAt + 1);
      try {
        scheduler.scheduleParked(run.id);
        scheduler.pump();
      } finally {
        now.mock.restore();
      }
      assert.equal(s.store.run(run.id).status, final.status);
      assert.equal(writes, 0);
    } finally {
      await s.cleanup();
    }
  }
});

test('the original run deadline still applies while an approved run waits for readmission', async () => {
  const gate = Promise.withResolvers<void>();
  let quickStarted = false,
    writes = 0;
  const s = await setup(
    new FixtureModel(async (a, m) => {
      if (a.id === 'agent/quick') {
        quickStarted = true;
        await gate.promise;
        return { text: 'quick ended' };
      }
      return m.some((x) => x.role === 'tool')
        ? { text: 'done' }
        : { calls: [{ id: 'guard', name: 'guarded', arguments: {} }] };
    }),
    { maxActiveRuns: 1, approvalTimeoutMs: 5000 },
  );
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish(
      'owner',
      makeBundle(agent({ id: 'agent/review', tools: [binding], limits: { timeoutMs: 60_000 } })),
    );
    s.store.publish('owner', makeBundle(agent({ id: 'agent/quick' })));
    const review = submit(s);
    await parked(s, review.id);
    // A short deadline set only once the run is parked: a 250 ms agent limit could expire before
    // the run even parked on a slow machine, which made this test flaky. The kernel reads the
    // stored deadline again when the approval is resolved, so this is the deadline it must keep.
    const parkedRun = s.store.run(review.id);
    parkedRun.checkpoint.deadlineAt = Date.now() + 1500;
    s.store.checkpoint(parkedRun, []);
    const deadline = parkedRun.checkpoint.deadlineAt;
    const quick = submit(s, 'agent/quick');
    await waitFor(() => quickStarted);
    s.kernel.decide(principal, review.id, s.store.approvals(review.id)[0]!.id, 'approve');
    assert.equal(s.store.run(review.id).status, 'queued');
    const result = await s.kernel.wait(review.id);
    assert.equal(result.status, 'incomplete');
    assert.equal(result.error?.code, 'run_timeout');
    assert.equal(result.checkpoint.deadlineAt, deadline);
    assert.equal(writes, 0);
    gate.resolve();
    assert.equal((await s.kernel.wait(quick.id)).status, 'completed');
  } finally {
    gate.resolve();
    await s.cleanup();
  }
});

test('shut down parked work resumes from confirmed steps and requires a fresh expired approval', async () => {
  let writes = 0,
    reads = 0;
  const model = new FixtureModel((_a, m) =>
    m.some((x) => x.role === 'tool')
      ? { text: 'done' }
      : {
          calls: [
            { id: 'guard', name: 'guarded', arguments: {} },
            { id: 'read', name: 'read', arguments: {} },
          ],
        },
  );
  const s = await setup(model, { maxActiveRuns: 1, approvalTimeoutMs: 5000 });
  let replacement: Awaited<ReturnType<typeof createGateway>> | undefined;
  try {
    const guarded = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    const read = installTool(s, 'read', false, async () => ({ value: ++reads }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [guarded, read] })));
    const run = submit(s);
    await parked(s, run.id);
    const prior = s.store.approvals(run.id)[0]!.id;
    assert.equal(reads, 1);
    await s.app.close();
    const next = new FixtureModel(() => ({ text: 'resumed' }));
    const runtime = new WorkerRuntime(
      s.runtime.config,
      s.runtime.handlers,
      new Map([['fixture', next]]),
    );
    replacement = await createGateway(s.config, runtime);
    assert.equal(replacement.store.run(run.id).status, 'interrupted');
    assert.equal(replacement.store.getApproval(prior, 'owner').status, 'expired');
    replacement.kernel.resume(principal, run.id);
    await waitFor(() => replacement!.store.run(run.id).checkpoint.suspension?.kind === 'approval');
    const actions = replacement.store.approvals(run.id);
    assert.equal(actions.length, 2);
    assert.equal(writes, 0);
    replacement.kernel.decide(
      principal,
      run.id,
      actions.find((a) => a.status === 'pending')!.id,
      'approve',
    );
    assert.equal((await replacement.kernel.wait(run.id)).status, 'completed');
    assert.equal(reads, 1);
    assert.equal(writes, 1);
    assert.equal(next.calls, 1);
  } finally {
    await replacement?.app.close();
    await s.cleanup();
  }
});

test('an uncertain parallel effect takes precedence over approval suspension and ordinary failures', async () => {
  const graph = parseGraph(
    {
      steps: [
        { id: 'wait', tool: 'wait', arguments: {} },
        { id: 'fail', tool: 'fail', arguments: {} },
        { id: 'unknown', tool: 'unknown', arguments: {} },
      ],
    },
    new Set(['wait', 'fail', 'unknown']),
  );
  await assert.rejects(
    () =>
      executeGraph(graph, 3, new AbortController().signal, async (step) => {
        if (step.tool === 'wait') throw new ApprovalSuspension(['approval-fixture']);
        if (step.tool === 'fail') throw new Fault('definite_failure', 'known failure');
        throw new Fault('effect_outcome_unknown', 'unknown fixture effect', 409, true);
      }),
    (error) => error instanceof Fault && error.uncertain,
  );
});

test('native approval waits keep their execution slot rather than pretending an opaque process paused', async () => {
  const s = await setup(basicModel(), { maxActiveRuns: 1, approvalTimeoutMs: 5000 });
  try {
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
          await emit({ type: 'approval', data: { tool: 'native-fixture' } });
          return { text: 'native fixture done', nativeState: {}, usage: null };
        },
      },
    );
    s.store.publish(
      'owner',
      makeBundle(agent({ id: 'agent/review', engine: 'adapter/native-fixture', model: 'default' })),
    );
    s.store.publish('owner', makeBundle(agent({ id: 'agent/quick' })));
    const native = submit(s);
    await waitFor(() => s.store.approvals(native.id).length === 1);
    const quick = submit(s, 'agent/quick');
    await sleep(30);
    assert.equal(s.store.run(quick.id).status, 'queued');
    assert.equal(s.store.run(native.id).checkpoint.suspension, undefined);
    assert.equal(s.hub.nodes.get('native')!.active, 1);
    s.kernel.decide(principal, native.id, s.store.approvals(native.id)[0]!.id, 'approve', {
      answers: { fixture: 'confirmed' },
    });
    assert.equal((await s.kernel.wait(native.id)).status, 'completed');
    assert.equal((await s.kernel.wait(quick.id)).status, 'completed');
  } finally {
    await s.cleanup();
  }
});

test('a denial received during readmission blocks already approved siblings before they can dispatch', async () => {
  const gate = Promise.withResolvers<void>();
  let quickStarted = false,
    writes = 0;
  const s = await setup(
    new FixtureModel(async (a, m) => {
      if (a.id === 'agent/quick') {
        quickStarted = true;
        await gate.promise;
        return { text: 'done' };
      }
      return m.some((x) => x.role === 'tool')
        ? { text: 'done' }
        : {
            calls: [
              { id: 'a', name: 'guarded', arguments: { label: 'a' } },
              { id: 'b', name: 'guarded', arguments: { label: 'b' } },
            ],
          };
    }),
    { maxActiveRuns: 1, approvalTimeoutMs: 5000 },
  );
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/quick' })));
    const review = submit(s);
    await parked(s, review.id);
    const actions = s.store.approvals(review.id);
    const quick = submit(s, 'agent/quick');
    await waitFor(() => quickStarted);
    s.kernel.decide(principal, review.id, actions[0]!.id, 'approve');
    assert.equal(s.store.run(review.id).status, 'queued');
    s.kernel.decide(principal, review.id, actions[1]!.id, 'deny');
    assert.equal((await s.kernel.wait(review.id)).status, 'failed');
    gate.resolve();
    await s.kernel.wait(quick.id);
    assert.equal(writes, 0);
  } finally {
    gate.resolve();
    await s.cleanup();
  }
});

test('a cancellation at the parking transition is not lost or later resurrected', async () => {
  const s = await setup(basicModel(), { maxActiveRuns: 1 });
  let writes = 0;
  let cancellation: ReturnType<typeof s.kernel.cancel> | undefined;
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    const run = submit(s);
    s.store.events.on(run.id, (event: RunEvent) => {
      if (event.type === 'run.parked') cancellation = s.kernel.cancel(principal, run.id);
    });
    assert.equal((await s.kernel.wait(run.id)).status, 'cancelled');
    assert.equal((await cancellation)?.status, 'cancelled');
    assert.equal(s.store.run(run.id).checkpoint.suspension, undefined);
    assert.ok(s.store.approvals(run.id).every((a) => a.status !== 'pending'));
    assert.equal(writes, 0);
  } finally {
    await s.cleanup();
  }
});

test('legacy approval replies embedded in detail remain usable on an explicitly resumed checkpoint', async () => {
  const s = await setup(basicModel(), { maxActiveRuns: 1 });
  let replacement: Awaited<ReturnType<typeof createGateway>> | undefined;
  let writes = 0;
  try {
    const binding = installTool(s, 'guarded', true, async () => ({ value: ++writes }));
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    const run = submit(s);
    await parked(s, run.id);
    const actionId = s.store.approvals(run.id)[0]!.id;
    await s.app.close();
    const legacy = new Store(s.config.dataDir);
    try {
      const action = legacy.getApproval(actionId, 'owner');
      action.status = 'approved';
      action.detail.response = {};
      delete action.response;
      // Reproduce the old writer's complete payload, without a current-format opening receipt.
      legacy
        .prepare('UPDATE approvals SET payload=? WHERE id=? AND run_id=?')
        .run(JSON.stringify(action), actionId, run.id);
    } finally {
      legacy.close();
    }
    const next = new FixtureModel(() => ({ text: 'resumed' }));
    replacement = await createGateway(
      s.config,
      new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', next]])),
    );
    replacement.kernel.resume(principal, run.id);
    assert.equal((await replacement.kernel.wait(run.id)).status, 'completed');
    assert.equal(writes, 1);
    assert.equal(next.calls, 1);
    assert.equal(replacement.store.approvals(run.id).length, 1);
  } finally {
    await replacement?.app.close();
    await s.cleanup();
  }
});

test('parked work still counts toward admission and a fresh idempotency key cannot bypass the quota', async () => {
  const s = await setup(basicModel(), { maxActiveRuns: 2, approvalTimeoutMs: 30_000 });
  try {
    const binding = installTool(s, 'guarded', true, async () => {
      throw new Error('No tool should be approved in this test.');
    });
    s.store.publish('owner', makeBundle(agent({ id: 'agent/review', tools: [binding] })));
    const invocation = invocationSchema.parse({
      agent: 'agent/review',
      input: 'quota fixture',
      background: true,
    });
    const runs = Array.from({ length: 32 }, (_, i) =>
      s.kernel.submit(principal, invocation, `quota-${i}`),
    );
    await waitFor(() => runs.every((r) => s.store.run(r.id).checkpoint.suspension));
    assert.equal(s.store.activeCount('owner'), 32);
    assert.equal(s.kernel.submit(principal, invocation, 'quota-0').id, runs[0]!.id);
    assert.throws(
      () => s.kernel.submit(principal, invocation, 'quota-new'),
      (error) => error instanceof Fault && error.status === 429,
    );
    const blocked = await s.request('POST', '/v1/invoke', invocation, undefined, {
      'Idempotency-Key': 'another-new-key',
    });
    assert.equal(blocked.statusCode, 429);
    assert.equal(s.driver.calls, 32);
    await s.kernel.cancel(principal, runs[0]!.id);
    const accepted = s.kernel.submit(principal, invocation, 'after-cancellation');
    await parked(s, accepted.id);
    assert.equal(s.store.activeCount('owner'), 32);
  } finally {
    await s.cleanup();
  }
});
