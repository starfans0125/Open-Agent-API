import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { RunEvent } from '../src/core/contracts.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, principal, secondToken, setup, token, waitFor } from './helpers.js';

const io = () =>
  Object.assign(Error('fixture: lost caller result acknowledgement'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });
const names = ['lookup', 'verify'],
  tools = names.map((name) => ({ type: 'function', name, parameters: { type: 'object' } }));
const headers = { 'x-oaa-client-tools': 'bridge' },
  url = '/v1/compat/responses';
const isWake = (e: RunEvent) => e.type === 'run.queued' && e.data.reason === 'approval_resolved';
const isReturn = (e: RunEvent) => e.type === 'approval.resolved' && e.data.kind === 'client_tool';
async function fixture(t: TestContext) {
  const s = await setup(
    new FixtureModel((_a, m) => {
      const results = m.filter((x) => x.role === 'tool');
      return results.length
        ? { text: results.map((x) => x.content).join('|') }
        : {
            text: 'before caller',
            calls: names.map((name) => ({ id: name, name, arguments: {} })),
          };
    }),
    { approvalTimeoutMs: 60000, maxActiveRuns: 1 },
  );
  t.after(() => s.cleanup());
  const base = await s.listen();
  s.store.publish('owner', makeBundle(agent()));
  const request = (body: Record<string, unknown>) =>
    s.request('POST', url, { model: 'agent/test', tools, ...body }, token, headers);
  const first = await request({ input: 'caller batch', tool_choice: 'required' });
  assert.equal(first.statusCode, 200, first.body);
  const id = String(first.headers['x-run-id']),
    outputs = first
      .json()
      .output.filter((x: { type: string }) => x.type === 'function_call')
      .map((x: { call_id: string; name: string }) => ({
        type: 'function_call_output',
        call_id: x.call_id,
        output: 'result:' + x.name,
      })) as { type: string; call_id: string; output: string }[];
  assert.equal(outputs.length, 2);
  await waitFor(
    () =>
      s.store.run(id).checkpoint.suspension?.kind === 'approval' &&
      s.kernel.stats().executing === 0,
  );
  const returned: RunEvent[] = [];
  s.store.events.on(id, (e: RunEvent) => {
    if (isReturn(e)) returned.push(e);
  });
  const key = s.auth.authenticate('Bearer ' + token).keyId!;
  const body = (items = outputs, none = true) => ({
    model: 'agent/test',
    tools,
    previous_response_id: id,
    input: items,
    ...(none ? { tool_choice: 'none' } : {}),
  });
  return {
    s,
    base,
    id,
    outputs,
    returned,
    body,
    post: (items = outputs, none = true) => request(body(items, none)),
    active: () => s.auth.keyUsage(key).activeRuns,
  };
}
type F = Awaited<ReturnType<typeof fixture>>;
function intercept(
  t: TestContext,
  f: F,
  change: (exec: (sql: string) => void) => void,
  readable = () => true,
) {
  const { s } = f,
    db = s.store.db,
    exec = db.exec.bind(db),
    prepare = s.store.prepare.bind(s.store);
  let armed = false,
    lost = false;
  db.function('return_written', () => {
    if (!lost) armed = true;
    return 1;
  });
  db.exec(
    "CREATE TEMP TRIGGER return_ack AFTER INSERT ON events WHEN NEW.type='approval.resolved' AND json_extract(NEW.payload,'$.kind')='client_tool' BEGIN SELECT return_written(); END",
  );
  t.mock.method(db, 'exec', (sql: string) => {
    if (!armed || sql !== 'COMMIT') return exec(sql);
    armed = false;
    lost = true;
    change(exec);
    throw io();
  });
  t.mock.method(s.store, 'prepare', (sql: string) => {
    if (lost && !readable() && sql.startsWith('SELECT 1 AS caller_results_confirmed')) throw io();
    return prepare(sql);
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
  test('caller result batch COMMIT: ' + mode, async (t) => {
    const f = await fixture(t),
      { s, id } = f,
      rolled = mode.includes('rollback') || mode === 'open',
      cancel = mode.startsWith('cancel');
    let readable = !mode.includes('-');
    const lost = intercept(
      t,
      f,
      (exec) => {
        if (mode !== 'open') exec(rolled ? 'ROLLBACK' : 'COMMIT');
      },
      () => readable,
    );
    const r = await f.post();
    assert.ok(lost());
    if (!readable) {
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'effect_outcome_unknown');
      assert.equal(r.json().error.run_id, id);
      assert.equal(r.headers['x-should-retry'], 'false');
      assert.equal(
        (await s.request('GET', '/v1/runs/' + id)).json().caller_results_confirmed,
        false,
      );
      assert.equal((await s.request('GET', '/v1/responses/' + id)).statusCode, 409);
      assert.equal((await f.post()).json().error.code, 'effect_outcome_unknown');
      assert.equal(s.store.allRuns().length, 1);
      assert.equal(f.returned.length, 0);
      assert.equal(f.active(), 1);
      assert.equal(s.driver.calls, 1);
      if (cancel) {
        assert.equal(
          (await s.request('POST', '/v1/responses/' + id + '/cancel', {}, secondToken)).statusCode,
          404,
        );
        assert.equal((await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode, 409);
      }
      if (mode.startsWith('restart')) {
        await s.app.close();
        const g = await createGateway(
          s.config,
          new WorkerRuntime(s.runtime.config, s.runtime.handlers, new Map([['fixture', s.driver]])),
        );
        try {
          await g.listen();
          if (rolled) {
            assert.ok(g.store.approvals(id).every((a) => a.status === 'pending'));
            assert.equal(g.store.run(id).checkpoint.toolChoice?.mode, 'required');
            const sent = await g.app.inject({
              method: 'POST',
              url,
              headers: { ...headers, authorization: 'Bearer ' + token },
              payload: f.body(),
            });
            assert.equal(sent.statusCode, 200, sent.body);
          }
          const end = await g.kernel.wait(id, false, AbortSignal.timeout(6000));
          assert.equal(end.status, 'completed');
          assert.equal(end.output.at(-1)?.text, 'result:lookup|result:verify');
          assert.equal(g.store.history(id).filter(isReturn).length, 2);
          assert.equal(g.store.history(id).filter(isWake).length, 1);
          assert.equal(s.driver.calls, 2);
        } finally {
          await g.app.close();
        }
        return;
      }
      readable = true;
      await waitFor(() => !s.store.actionWrites.has(id));
    } else assert.equal(r.statusCode, rolled ? 500 : 200, r.body);
    if (rolled && !cancel) {
      assert.ok(s.store.approvals(id).every((a) => a.status === 'pending'));
      assert.equal(s.store.run(id).checkpoint.bridge?.delivered, 0);
      assert.equal(s.store.run(id).checkpoint.toolChoice?.mode, 'required');
      assert.equal(f.returned.length, 0);
      assert.equal((await f.post()).statusCode, 200);
    }
    await waitFor(() => f.active() === 0);
    const run = s.store.run(id),
      history = s.store.history(id),
      audits = history.filter(isReturn),
      applied = !(cancel && rolled);
    assert.equal(run.status, cancel ? 'cancelled' : 'completed');
    assert.equal(run.checkpoint.toolChoice?.mode, applied ? 'none' : 'required');
    assert.equal(run.checkpoint.bridge?.delivered, applied ? 1 : 0);
    assert.equal(audits.length, applied ? 2 : 0);
    assert.deepEqual(f.returned, audits);
    assert.equal(history.filter(isWake).length, cancel ? 0 : 1);
    assert.equal(s.driver.calls, cancel ? 1 : 2);
    assert.ok(s.store.approvals(id).every((a) => a.status === (applied ? 'approved' : 'expired')));
    assert.ok(
      !JSON.stringify((await s.request('GET', '/v1/runs/' + id)).json()).includes('callerReceipt'),
    );
    if (!cancel) {
      const replay = await f.post(
        f.outputs.map((o) => ({ ...o, output: 'do not overwrite' })),
        false,
      );
      assert.equal(replay.statusCode, 200, replay.body);
      assert.equal(replay.headers['x-run-id'], id);
      assert.equal(replay.json().output.at(-1).content[0].text, 'result:lookup|result:verify');
      assert.equal(s.store.history(id).filter(isReturn).length, 2);
      assert.equal(s.driver.calls, 2);
    }
  });

for (const damaged of [
  'sibling-audit',
  'sibling-output',
  'receipt',
  'delivery',
  'option',
  'baseline',
] as const)
  test(
    'a disputed batch cannot deliver a surviving result after restart: ' + damaged,
    async (t) => {
      const f = await fixture(t),
        { s, id, outputs } = f,
        db = s.store.db;
      intercept(t, f, (exec) => {
        exec('COMMIT');
        if (damaged === 'sibling-audit')
          db.prepare(
            "DELETE FROM events WHERE run_id=? AND type='approval.resolved' AND json_extract(payload,'$.approval_id')=?",
          ).run(id, outputs[1]!.call_id);
        if (damaged === 'sibling-output')
          db.prepare(
            "UPDATE approvals SET payload=json_set(payload,'$.response.output','other bytes') WHERE id=?",
          ).run(outputs[1]!.call_id);
        if (damaged === 'receipt')
          db.prepare(
            "UPDATE approvals SET payload=json_remove(payload,'$.callerReceipt') WHERE id=?",
          ).run(outputs[1]!.call_id);
        if (damaged === 'delivery')
          db.prepare(
            "UPDATE runs SET payload=json_set(payload,'$.checkpoint.bridge.delivered',0) WHERE id=?",
          ).run(id);
        if (damaged === 'option')
          db.prepare(
            "UPDATE runs SET payload=json_set(payload,'$.checkpoint.toolChoice.mode','required') WHERE id=?",
          ).run(id);
        if (damaged === 'baseline')
          db.prepare("UPDATE run_output_baselines SET payload='[ ]' WHERE run_id=?").run(id);
      });
      assert.equal((await f.post()).statusCode, 409);
      assert.equal(f.returned.length, 0);
      assert.equal(f.active(), 1);
      assert.equal(s.driver.calls, 1);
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
        assert.equal(g.store.terminalPublications.issue(id)?.boundary, 'caller');
        const survivor = await g.app.inject({
          method: 'POST',
          url,
          headers: { ...headers, authorization: 'Bearer ' + token },
          payload: f.body([outputs[0]!]),
        });
        assert.equal(survivor.statusCode, 409);
        assert.equal(survivor.json().error.run_id, id);
        assert.equal(g.store.allRuns().length, 1);
        assert.equal(s.driver.calls, 1);
        assert.equal(g.store.history(id).filter(isWake).length, 0);
      } finally {
        await g.app.close();
      }
    },
  );

test('another batch reusing the same SQLite event IDs and time cannot publish our return', async (t) => {
  const f = await fixture(t),
    { s, id } = f,
    db = s.store.db,
    receipts: string[] = [],
    intervals: number[][] = [];
  const mark = () => {
    const row = db
      .prepare(
        "SELECT json_extract(payload,'$.callerReceipt.attempt') AS nonce,json_extract(payload,'$.callerReceipt.first') AS start,json_extract(payload,'$.callerReceipt.last') AS end FROM approvals WHERE id=?",
      )
      .get(f.outputs[0]!.call_id)!;
    receipts.push(String(row.nonce));
    intervals.push([Number(row.start), Number(row.end)]);
  };
  const at = Date.now(),
    clock = t.mock.method(Date, 'now', () => at);
  intercept(t, f, (exec) => {
    mark();
    exec('ROLLBACK');
    const competing = s.store.callerResults.submit(
      s.store.run(id),
      f.outputs,
      principal.name,
      true,
      () => {},
    );
    assert.ok(competing && !(competing instanceof Promise));
    mark();
  });
  assert.throws(() => s.kernel.resolveClientTools(principal, f.outputs, { disableTools: true }), {
    code: 'effect_outcome_unknown',
  });
  clock.mock.restore();
  await Promise.resolve();
  assert.equal(receipts.length, 2);
  assert.notEqual(receipts[0], receipts[1]);
  assert.deepEqual(intervals[0], intervals[1]);
  assert.equal(s.store.history(id).filter(isReturn).length, 2);
  assert.equal(f.returned.length, 2);
  assert.equal(s.driver.calls, 1);
  assert.equal(f.active(), 1);
});

test('invalid batches cannot change an existing tool choice or delivery cursor', async (t) => {
  const f = await fixture(t),
    { s, id, outputs } = f;
  const state = () => ({
    run: s.store.db.prepare('SELECT payload FROM runs WHERE id=?').get(id),
    actions: s.store.approvals(id),
    history: s.store.history(id),
  });
  const initial = state();
  for (const items of [
    [outputs[0]!, outputs[0]!],
    [outputs[0]!, { ...outputs[1]!, call_id: 'unknown_call' }],
  ]) {
    const rejected = await f.post(items);
    assert.equal(rejected.statusCode, 409, rejected.body);
    assert.deepEqual(state(), initial);
  }
  assert.equal((await f.post([outputs[0]!], false)).statusCode, 200);
  assert.equal(s.store.run(id).checkpoint.toolChoice?.mode, 'required');
  const once = state();
  const replay = await f.post([{ ...outputs[0]!, output: 'replay' }], true);
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(state(), once);
  const finished = await f.post([{ ...outputs[0]!, output: 'not used' }, outputs[1]!], true);
  assert.equal(finished.statusCode, 200, finished.body);
  assert.equal(finished.json().output.at(-1).content[0].text, 'result:lookup|result:verify');
  assert.equal(s.store.run(id).checkpoint.toolChoice?.mode, 'none');
  assert.equal(f.returned.length, 2);
});

test('an unreadable caller target never falls through to submitting another agent run', async (t) => {
  const f = await fixture(t),
    { s } = f,
    read = s.store.getApproval.bind(s.store);
  let once = true;
  t.mock.method(s.store, 'getApproval', (...args: Parameters<typeof read>) => {
    if (once) {
      once = false;
      throw io();
    }
    return read(...args);
  });
  const reply = await s.request(
    'POST',
    url,
    { model: 'agent/test', tools, input: f.outputs, tool_choice: 'none' },
    token,
    headers,
  );
  assert.equal(reply.statusCode, 500);
  assert.equal(s.store.allRuns().length, 1);
  assert.equal(s.driver.calls, 1);
  assert.equal(s.store.run(f.id).checkpoint.toolChoice?.mode, 'required');
  assert.equal(f.returned.length, 0);
});

test('expiry before COMMIT rolls back staged results and tool options', async (t) => {
  const f = await fixture(t),
    { s, id } = f,
    now = Date.now,
    offset = s.store.approvals(id)[0]!.expiresAt - now() + 1;
  let advance = false;
  t.mock.method(Date, 'now', () => now() + (advance ? offset : 0));
  s.store.db.function('expire_return', () => {
    advance = true;
    return 1;
  });
  s.store.db.exec(
    "CREATE TEMP TRIGGER expire_return AFTER INSERT ON events WHEN NEW.type='approval.resolved' AND json_extract(NEW.payload,'$.kind')='client_tool' BEGIN SELECT expire_return(); END",
  );
  assert.equal((await f.post()).json().error.code, 'invalid_continuation');
  const done = await s.kernel.wait(id, false, AbortSignal.timeout(6000));
  assert.equal(done.error?.code, 'client_tool_timeout');
  assert.equal(f.returned.length, 0);
  assert.equal(done.checkpoint.toolChoice?.mode, 'required');
  assert.equal(done.checkpoint.bridge?.delivered, 0);
  assert.equal(s.driver.calls, 1);
});

for (const mode of [
  'resume',
  'duplicate',
  'siblings',
  'progress',
  'cancel',
  'disconnect',
  'revoked',
  'replaced',
] as const)
  test('contended caller result publication: ' + mode, async (t) => {
    const f = await fixture(t),
      { s, base, id, outputs } = f,
      other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
    const controller = new AbortController();
    let reduced = false;
    const original = s.auth.revalidate.bind(s.auth);
    t.mock.method(s.auth, 'revalidate', (header: string | undefined) => {
      const p = original(header);
      return reduced ? { ...p, agents: [] } : p;
    });
    try {
      other.exec('BEGIN IMMEDIATE');
      const send = (items = outputs, none = true) =>
        fetch(base + url, {
          method: 'POST',
          headers: {
            ...headers,
            authorization: 'Bearer ' + token,
            'content-type': 'application/json',
          },
          body: JSON.stringify(f.body(items, none)),
          signal: controller.signal,
        }).then(
          (r) => r,
          () => undefined,
        );
      const first = send(mode === 'siblings' ? [outputs[0]!] : outputs);
      await waitFor(() => s.store.actionWrites.has(id));
      assert.ok(other.isTransaction && !s.store.db.isTransaction);
      const health = await fetch(base + '/health', { signal: AbortSignal.timeout(2000) });
      assert.equal(health.status, 200);
      await health.text();
      assert.ok(s.store.approvals(id).every((a) => a.status === 'pending'));
      assert.equal(s.store.run(id).checkpoint.toolChoice?.mode, 'required');
      const second =
        mode === 'duplicate'
          ? send(
              outputs.map((o) => ({ ...o, output: 'later' })),
              false,
            )
          : mode === 'siblings'
            ? send([outputs[1]!], false)
            : undefined;
      if (second) await new Promise((resolve) => setTimeout(resolve, 25));
      const cancel = mode === 'cancel' ? s.kernel.cancel(principal, id) : undefined;
      if (mode === 'disconnect') controller.abort();
      if (mode === 'revoked') reduced = true;
      if (cancel || mode === 'disconnect' || mode === 'revoked')
        await waitFor(() => !s.store.actionWrites.has(id));
      const progress =
        mode === 'progress'
          ? Number(
              other
                .prepare(
                  "INSERT INTO events(run_id,type,time,payload) VALUES(?,'tool.progress',?,'{}')",
                )
                .run(id, Date.now()).lastInsertRowid,
            )
          : undefined;
      if (mode === 'replaced')
        other
          .prepare(
            "UPDATE runs SET payload=json_set(payload,'$.metadata.new_generation',1) WHERE id=?",
          )
          .run(id);
      assert.ok(other.isTransaction);
      other.exec('COMMIT');
      const r = await first;
      if (mode === 'cancel') {
        assert.equal((await cancel)!.status, 'cancelled');
        assert.equal((await r!.json()).error.code, 'cancelled');
      } else if (mode === 'revoked' || mode === 'replaced') {
        assert.equal(r?.status, mode === 'revoked' ? 403 : 409);
        await r?.text();
      } else if (mode === 'disconnect') assert.equal(r, undefined);
      else {
        assert.equal(r?.status, 200);
        const firstBody = await r!.json();
        if (mode === 'duplicate') assert.equal(firstBody.metadata['oaa.status'], 'completed');
        if (second) {
          const b = await second;
          assert.equal(b?.status, 200);
          const replay = await b!.json();
          if (mode === 'duplicate') assert.equal(replay.metadata['oaa.status'], 'completed');
        }
        const end = await s.kernel.wait(id, false, AbortSignal.timeout(5000));
        assert.equal(end.output.at(-1)?.text, 'result:lookup|result:verify');
        assert.equal(s.store.history(id).filter(isReturn).length, 2);
        if (progress !== undefined)
          assert.ok(s.store.approvals(id).every((a) => a.response?.cursor === progress));
        assert.equal(s.driver.calls, 2);
        return;
      }
      assert.equal(s.store.history(id).filter(isReturn).length, 0);
      assert.equal(s.driver.calls, 1);
      assert.equal(s.store.run(id).checkpoint.toolChoice?.mode, 'required');
    } finally {
      controller.abort();
      if (other.isTransaction) other.exec('ROLLBACK');
      other.close();
    }
  });
