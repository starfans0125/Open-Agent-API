import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import type { AcpTimings } from '../src/engines/acp.js';
import {
  CALLER_RELAY_PAYLOAD_BYTES,
  callerToolPermission,
  openCallerRelay,
} from '../src/engines/caller-relay.js';
import { advertisedExecution } from '../src/fabric/network.js';
import { workPlacement } from '../src/fabric/placement.js';
import { conversionProfile } from '../src/engines/conformance.js';
import { GATEWAY_FEATURES } from '../src/gateway/server.js';
import { abandonCallerTool } from '../src/kernel/client-tools.js';
import { queueCallerAbandonments } from '../src/kernel/caller-abandonment.js';
import { makeBundle, builtin } from '../src/lang/bundle.js';
import type { Run, WorkEvent } from '../src/core/contracts.js';
import { sha } from '../src/core/util.js';
import { agent, setup, token, waitFor } from './helpers.js';

// 外部智能体（ACP）的调用方工具桥接（docs/harness.md）：协议级假智能体经 MCP 中继调用调用方工具。
// 需要起子进程（假智能体、中继），不监听 TCP 端口（中继只用 Unix 域套接字）。

type Fixture = Awaited<ReturnType<typeof setup>>;
const fixture = path.resolve('test/fixtures/acp-caller-agent.mjs');
const fast: AcpTimings = { handshakeTimeoutMs: 5_000, cancelGraceMs: 1_000, exitGraceMs: 1_000 };
const BRIDGE = { 'x-oaa-client-tools': 'bridge' };
const EDIT_SCHEMA = {
  type: 'object',
  properties: { path: { type: 'string' } },
  required: ['path'],
};
const EDIT = {
  type: 'function',
  function: { name: 'edit-file', description: 'Edit a file.', parameters: EDIT_SCHEMA },
};
const LINT = {
  type: 'function',
  function: { name: 'lint', parameters: { type: 'object', properties: {} } },
};
type Call = {
  name: string;
  arguments?: Record<string, unknown>;
  cancelWhenFile?: string;
  argumentBytes?: number;
};
const script = (groups: Call[][], extra: Record<string, unknown> = {}) =>
  `Do the task.\nSCRIPT:${JSON.stringify({ groups, ...extra })}`;
const user = (content: string) => ({ role: 'user', content });
const edit = (p = 'a.ts'): Call => ({ name: 'edit-file', arguments: { path: p } });
const lint: Call = { name: 'lint', arguments: {} };
const toolMessage = (id: string, content: string) => ({ role: 'tool', tool_call_id: id, content });
const assistantCalls = (calls: { id: string }[]) => ({
  role: 'assistant',
  content: null,
  tool_calls: calls,
});

async function acpSetup(extra: Record<string, unknown> = {}) {
  const s = await setup(undefined, { approvalTimeoutMs: 15_000, ...extra });
  const entry = () => ({
    transport: 'acp' as const,
    command: process.execPath,
    args: [fixture],
    enabled: true,
  });
  s.config.localWorker!.adapters.caller = entry();
  s.runtime.config.adapters.caller = entry();
  s.runtime.acpTimings = fast;
  const published = await s.request('POST', '/v1/agents/publish-native', {
    id: 'agent/caller',
    engine: 'adapter/caller',
    models: ['default'],
    approvals: 'ask',
  });
  assert.equal(published.statusCode, 200, published.body);
  return s;
}

function liveCallerRun(t: TestContext, s: Fixture) {
  let live: Run | undefined;
  const open = s.store.openApproval.bind(s.store);
  t.mock.method(s.store, 'openApproval', (...args: Parameters<typeof open>) => {
    if (args[1].kind === 'client_tool') live = args[0];
    return open(...args);
  });
  return () => {
    assert.ok(live);
    return live;
  };
}
const chat = (
  s: Fixture,
  body: Record<string, unknown>,
  headers: Record<string, string> = BRIDGE,
  key = token,
) =>
  s.request(
    'POST',
    '/v1/compat/chat/completions',
    { model: 'agent/caller', tools: [EDIT, LINT], ...body },
    key,
    headers,
  );
const post = (s: Fixture, url: string, body: Record<string, unknown>) =>
  s.request('POST', url, { model: 'agent/caller', ...body }, token, BRIDGE);
const workspace = (s: Fixture, runId: string) =>
  path.join(
    s.runtime.config.dataDir,
    'sessions',
    sha('owner').slice(0, 16),
    s.store.run(runId).sessionId,
  );
async function fixtureLog(s: Fixture, runId: string): Promise<string[]> {
  const file = path.join(workspace(s, runId), '.acp-caller.log');
  return existsSync(file) ? (await readFile(file, 'utf8')).trim().split('\n') : [];
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** 每个 mcpServers 条目的套接字与令牌文件都已删除，每个中继进程都已退出。 */
async function assertClean(s: Fixture, runId: string) {
  const lines = await fixtureLog(s, runId);
  const files = lines
    .filter((l) => l.startsWith('session/new:') || l.startsWith('session/load:'))
    .flatMap((l) => JSON.parse(l.slice(l.indexOf(':') + 1)) as { args: string[] }[])
    .flatMap((server) => [server.args[3]!, server.args[5]!]);
  const pids = lines.filter((l) => l.startsWith('relay-pid:')).map((l) => Number(l.slice(10)));
  await waitFor(() => files.every((f) => !existsSync(f)) && pids.every((p) => !alive(p)), 10_000);
  for (const f of files) assert.equal(existsSync(path.dirname(f)), false, 'relay dir removed');
}
const eventTypes = (s: Fixture, runId: string) => s.store.history(runId).map((e) => e.type);
const frames = (body: string) =>
  body
    .split('\n\n')
    .filter(Boolean)
    .map((f) => {
      assert.ok(f.startsWith('data: '), f);
      const data = f.slice(6);
      return data === '[DONE]' ? '[DONE]' : JSON.parse(data);
    });

for (const outcome of ['confirm', 'cancel', 'changed-sibling'] as const)
  test(
    'acp bridge: a live relay only receives the complete confirmed return: ' + outcome,
    async (t) => {
      const s = await acpSetup({ approvalTimeoutMs: 60000 });
      t.after(() => s.cleanup());
      const messages = [user(script([[edit(), lint]]))];
      const first = await chat(s, { messages });
      assert.equal(first.statusCode, 200, first.body);
      const id = String(first.headers['x-run-id']),
        message = first.json().choices[0].message;
      const calls = message.tool_calls as { id: string; function: { name: string } }[];
      assert.equal(calls.length, 2);
      const db = s.store.db,
        exec = db.exec.bind(db),
        prepare = s.store.prepare.bind(s.store);
      let armed = false,
        lost = false,
        readable = false;
      const io = () =>
        Object.assign(Error('fixture: missing caller COMMIT acknowledgement'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      db.function('return_seen', () => {
        if (!lost) armed = true;
        return 1;
      });
      db.exec(
        "CREATE TEMP TRIGGER return_ack AFTER INSERT ON events WHEN NEW.type='approval.resolved' AND json_extract(NEW.payload,'$.kind')='client_tool' BEGIN SELECT return_seen(); END",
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
        if (lost && !readable && sql.startsWith('SELECT 1 AS caller_results_confirmed')) throw io();
        return prepare(sql);
      });
      const reply = await chat(s, {
        messages: [
          ...messages,
          message,
          ...calls.map((c) => toolMessage(c.id, 'return:' + c.function.name)),
        ],
        tool_choice: 'none',
      });
      assert.equal(reply.statusCode, 409, reply.body);
      assert.equal(reply.json().error.run_id, id);
      for (const call of calls)
        s.store.events.emit('approval:' + call.id, s.store.getApproval(call.id, 'owner'));
      await new Promise((resolve) => setImmediate(resolve));
      const completed = () =>
        s.store
          .history(id)
          .filter((e) => e.type === 'tool.completed' && e.data.node_id === 'caller');
      assert.equal(completed().length, 0);
      if (outcome === 'cancel')
        assert.equal((await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode, 409);
      if (outcome === 'changed-sibling')
        s.store.events.once('approval:' + calls[0]!.id, () => {
          db.prepare(
            "UPDATE approvals SET payload=json_set(payload,'$.response.output','changed') WHERE id=?",
          ).run(calls[1]!.id);
        });
      readable = true;
      await waitFor(() => !s.store.actionWrites.has(id));
      if (outcome === 'changed-sibling') {
        await assert.rejects(s.kernel.wait(id, false, AbortSignal.timeout(8000)), {
          code: 'effect_outcome_unknown',
        });
        assert.equal(completed().length, 0);
        return;
      }
      const end = await s.kernel.wait(id, false, AbortSignal.timeout(8000));
      if (outcome === 'cancel') {
        assert.equal(end.status, 'interrupted');
        assert.equal(completed().length, 0);
      } else {
        assert.equal(end.status, 'completed');
        assert.equal(completed().length, 2);
        assert.equal(end.checkpoint.toolChoice?.mode, 'none');
        assert.match(end.output.at(-1)!.text, /edit-file=return:edit-file/);
        assert.match(end.output.at(-1)!.text, /lint=return:lint/);
      }
      await assertClean(s, id);
    },
  );

test('acp bridge: an expiring return does not block the gateway or deliver a late result', async (t) => {
  const s = await acpSetup({ approvalTimeoutMs: 60000 });
  t.after(() => s.cleanup());
  const base = await s.listen(),
    messages = [user(script([[edit()]]))];
  const first = await chat(s, { messages }),
    id = String(first.headers['x-run-id']),
    reply = first.json().choices[0].message;
  const action = s.store.approvals(id)[0]!,
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  try {
    other.exec('BEGIN IMMEDIATE');
    const ret = chat(s, { messages: [...messages, reply, toolMessage(action.id, 'too late')] });
    await waitFor(() => s.store.actionWrites.has(id));
    const now = Date.now,
      offset = action.expiresAt - now() + 1;
    t.mock.method(Date, 'now', () => now() + offset);
    s.store.events.emit('approval:' + action.id, action);
    assert.equal((await ret).statusCode, 409);
    const health = await fetch(base + '/health', { signal: AbortSignal.timeout(2000) });
    assert.equal(health.status, 200);
    await health.text();
    assert.ok(other.isTransaction);
    assert.equal(s.store.getApproval(action.id, 'owner').status, 'pending');
    other.exec('ROLLBACK');
    const final = await s.kernel.wait(id, false, AbortSignal.timeout(8000));
    assert.deepEqual([final.status, final.error?.code], ['failed', 'client_tool_timeout']);
    assert.equal(s.store.getApproval(action.id, 'owner').status, 'expired');
    assert.equal(
      s.store
        .history(id)
        .filter((e) => e.type === 'tool.failed' && e.data.step_id === action.stepId).length,
      1,
    );
    assert.equal(s.store.history(id).filter((e) => e.type === 'approval.resolved').length, 0);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  }
});

for (const first of ['return', 'abandon'] as const)
  test(
    'acp bridge: a contended abandonment cannot overwrite a caller return (' + first + ' first)',
    async (t) => {
      const s = await acpSetup({ approvalTimeoutMs: 60000 });
      t.after(() => s.cleanup());
      const live = liveCallerRun(t, s);
      const base = await s.listen(),
        opening = await chat(s, { messages: [user(script([[edit()]]))] }),
        id = String(opening.headers['x-run-id']);
      const run = live(),
        action = s.store.approvals(id)[0]!,
        db = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
      const ctl = new AbortController(),
        p = s.auth.authenticate('Bearer ' + token);
      const abandon = () =>
        abandonCallerTool(s.store, run, action.detail.relay_call_id, ctl.signal);
      const submit = () =>
        Promise.resolve(
          s.kernel.resolveClientTools(p, [{ call_id: action.id, output: 'winner' }]),
        ).then(
          () => undefined,
          (err: unknown) => err as { code: string },
        );
      try {
        db.exec('BEGIN IMMEDIATE');
        const a = first === 'abandon' ? abandon() : undefined,
          ret = submit(),
          b = a ?? abandon();
        const health = await fetch(base + '/health', { signal: AbortSignal.timeout(2000) });
        assert.equal(health.status, 200);
        await health.text();
        assert.equal(s.store.getApproval(action.id, 'owner').status, 'pending');
        assert.ok(db.isTransaction);
        db.exec('ROLLBACK');
        const result = await ret;
        await b;
        const end = await s.kernel.wait(id, false, AbortSignal.timeout(8000)),
          saved = s.store.getApproval(action.id, 'owner');
        if (first === 'return') {
          assert.equal(result, undefined);
          assert.equal(saved.response?.output, 'winner');
          assert.match(end.output.at(-1)!.text, /winner/);
        } else {
          assert.equal(result?.code, 'invalid_continuation');
          assert.equal(saved.status, 'expired');
          assert.equal(saved.response?.abandoned, true);
        }
        assert.equal(
          s.store
            .history(id)
            .filter((e) => e.type === 'approval.resolved' && e.data.kind === 'client_tool').length,
          first === 'return' ? 1 : 0,
        );
      } finally {
        ctl.abort();
        if (db.isTransaction) db.exec('ROLLBACK');
        db.close();
      }
    },
  );

for (const rollback of [false, true])
  test(`acp bridge: batched cancellation checks a lost acknowledgement without losing a prior result (rollback=${rollback})`, async (t) => {
    const s = await acpSetup();
    t.after(() => s.cleanup());
    const live = liveCallerRun(t, s);
    const messages = [
      user(script([[edit('result.ts'), edit('drop-a.ts'), edit('drop-b.ts'), edit('keep.ts')]])),
    ];
    const first = await chat(s, { messages });
    assert.equal(first.statusCode, 200, first.body);
    const id = String(first.headers['x-run-id']);
    await waitFor(() => s.store.approvals(id).length === 4);
    const byPath = (path: string) =>
      s.store.approvals(id).find((a) => (a.detail.arguments as { path: string }).path === path)!;
    const result = byPath('result.ts');
    const droppedSteps = new Set([byPath('drop-a.ts').stepId, byPath('drop-b.ts').stepId]);
    const publishedFailures: string[] = [];
    s.store.events.on(id, (event) => {
      const step = String(event.data.step_id);
      if (event.type === 'tool.failed' && droppedSteps.has(step)) publishedFailures.push(step);
    });
    const run = live();
    const stop = new AbortController();
    const abandon = queueCallerAbandonments(s.store, run, stop.signal);
    const external = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
    const db = s.store.db;
    const exec = db.exec.bind(db);
    const prepare = s.store.prepare.bind(s.store);
    let touched = false,
      commits = 0,
      readable = false;
    db.function('mark_abandon', () => {
      touched = true;
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER batch_ack AFTER UPDATE ON approvals
    WHEN json_extract(NEW.payload,'$.response.abandoned')=1
      AND json_extract(OLD.payload,'$.status')='pending'
    BEGIN SELECT mark_abandon(); END`);
    db.exec = (sql) => {
      exec(sql === 'COMMIT' && touched && commits === 0 && rollback ? 'ROLLBACK' : sql);
      if (sql === 'COMMIT' && touched) {
        touched = false;
        commits++;
        if (commits === 1)
          throw Object.assign(new Error('fixture lost the cancellation commit acknowledgement'), {
            code: 'ERR_SQLITE_ERROR',
            errcode: 10,
          });
      }
      if (sql === 'ROLLBACK') touched = false;
    };
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (commits === 1 && !readable && sql.startsWith('SELECT 1 AS terminal_confirmed'))
        throw new Error('fixture cannot read the cancellation receipt yet');
      return prepare(sql);
    });
    try {
      external.exec('BEGIN IMMEDIATE');
      const returning = Promise.resolve(
        s.kernel.resolveClientTools(s.auth.authenticate('Bearer ' + token), [
          { call_id: result.id, output: 'returned first' },
        ]),
      );
      const dropping = Promise.all(
        ['result.ts', 'drop-a.ts', 'drop-b.ts'].map((name) =>
          abandon(String(byPath(name).detail.relay_call_id)),
        ),
      );
      const returnAck = returning.then(
        () => undefined,
        (error: unknown) => error,
      );
      void dropping.catch(() => {});
      await Promise.resolve();
      external.exec('ROLLBACK');
      await waitFor(() => s.store.terminalPublications.issue(id)?.boundary === 'caller');
      const held = s.store.terminalPublications.issue(id);
      const returnError = await returnAck;
      if (returnError !== undefined) assert.equal(returnError, held);
      assert.deepEqual(publishedFailures, []);
      const drop = byPath('drop-a.ts');
      assert.equal(drop.status, rollback ? 'pending' : 'expired');
      const base = '/v1/runs/' + id;
      for (const route of [
        '/actions',
        '/state',
        '/wait?timeout_ms=0',
        '/timeline',
        '/steps',
        '/steps/' + drop.stepId,
        '/steps/' + drop.stepId + '/content',
        '/actions/' + drop.id + '/content',
      ]) {
        const observation = await s.request(
          'GET',
          base + route,
          undefined,
          token,
          route === '/timeline' ? { 'if-none-match': '*' } : {},
        );
        assert.equal(observation.statusCode, 409, route);
        assert.equal(observation.json().error.code, 'effect_outcome_unknown', route);
        assert.equal(observation.json().error.run_id, id, route);
        assert.equal(observation.headers['x-should-retry'], 'false', route);
      }
      const diagnostic = await s.request('GET', base);
      assert.equal(diagnostic.statusCode, 200);
      assert.equal(diagnostic.json().caller_results_confirmed, false);
      const foreign = await s.request(
        'GET',
        base + '/state',
        undefined,
        'test-second-owner-key-not-a-provider-key-000001',
      );
      assert.equal(foreign.statusCode, 404);
      assert.equal(foreign.json().error.code, 'run_not_found');
      readable = true;
      await dropping;
      assert.deepEqual(new Set(publishedFailures), droppedSteps);
      assert.equal(publishedFailures.length, 2);
      assert.equal(commits, rollback ? 2 : 1);
      assert.equal(byPath('result.ts').response?.output, 'returned first');
      for (const name of ['drop-a.ts', 'drop-b.ts']) {
        assert.equal(byPath(name).status, 'expired');
        assert.equal(byPath(name).response?.abandoned, true);
      }
      const keep = byPath('keep.ts');
      assert.equal(keep.status, 'pending');
      const state = await s.request('GET', base + '/state');
      assert.equal(state.statusCode, 200, state.body);
      assert.equal(state.json().steps.failed, 2);
      assert.deepEqual(
        state.json().pending_actions.map((action: { id: string }) => action.id),
        [keep.id],
      );
      const end = await chat(s, {
        messages: [...messages, assistantCalls([keep]), toolMessage(keep.id, 'kept')],
      });
      assert.equal(end.statusCode, 200, end.body);
      assert.equal(end.headers['x-run-id'], id);
      assert.match(end.json().choices[0].message.content, /returned first.*kept/);
    } finally {
      readable = true;
      db.exec = exec;
      stop.abort();
      if (external.isTransaction) external.exec('ROLLBACK');
      external.close();
    }
  });

test('acp bridge: cancellation bounds multi-action bytes and still accepts a large singleton', async (t) => {
  const s = await acpSetup();
  t.after(() => s.cleanup());
  const live = liveCallerRun(t, s);
  const messages = [
    user(
      script([
        [
          { ...edit('a.ts'), argumentBytes: 400_000 },
          { ...edit('b.ts'), argumentBytes: 400_000 },
          { ...edit('c.ts'), argumentBytes: 400_000 },
          { ...edit('large.ts'), argumentBytes: CALLER_RELAY_PAYLOAD_BYTES - 64 * 1024 },
          edit('last.ts'),
        ],
      ]),
    ),
  ];
  const first = await chat(s, { messages });
  assert.equal(first.statusCode, 200, first.body);
  const id = String(first.headers['x-run-id']);
  await waitFor(() => s.store.approvals(id).length === 5);
  const actions = s.store.approvals(id);
  const large = actions.find((a) => (a.detail.arguments as { path: string }).path === 'large.ts');
  assert.ok(large);
  const original = s.store.getStep(large.stepId)!;
  const db = s.store.db;
  const exec = db.exec.bind(db);
  const groups: { count: number; bytes: number }[] = [];
  const observed = Promise.withResolvers<{ pending: number; failed: number; writing: boolean }>();
  let count = 0,
    bytes = 0;
  db.function('mark_cancel_bytes', (size) => {
    count++;
    bytes += Number(size);
    return 1;
  });
  db.exec(`CREATE TEMP TRIGGER mark_cancel_bytes AFTER UPDATE ON approvals
    WHEN json_extract(NEW.payload,'$.response.abandoned')=1
      AND json_extract(OLD.payload,'$.status')='pending'
    BEGIN SELECT mark_cancel_bytes(length(CAST(OLD.payload AS BLOB))); END`);
  t.mock.method(db, 'exec', (sql: string) => {
    exec(sql);
    if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      if (sql === 'COMMIT' && count) {
        groups.push({ count, bytes });
        if (groups.length === 1)
          setImmediate(() => {
            try {
              const state = s.store.runState(id, 'owner');
              observed.resolve({
                pending: state.pending_actions.length,
                failed: state.steps.failed ?? 0,
                writing: db.isTransaction,
              });
            } catch (error) {
              observed.reject(error);
            }
          });
      }
      bytes = count = 0;
    }
  });
  const abandon = queueCallerAbandonments(s.store, live(), AbortSignal.timeout(10_000));
  const [between] = await Promise.all([
    observed.promise,
    Promise.all(actions.map((action) => abandon(String(action.detail.relay_call_id)))),
  ]);
  assert.deepEqual(between, { pending: 3, failed: 2, writing: false });
  assert.deepEqual(
    groups.map((group) => group.count),
    [2, 1, 1, 1],
  );
  assert.ok(groups.every((group) => group.count === 1 || group.bytes <= 1024 * 1024));
  assert.ok(groups.some((group) => group.count === 1 && group.bytes > 1024 * 1024));
  const final = await s.kernel.wait(id, false, AbortSignal.timeout(10_000));
  assert.equal(final.status, 'completed');
  assert.ok(s.store.approvals(id).every((action) => action.status === 'expired'));
  const failed = s.store.getStep(large.stepId)!;
  assert.equal(sha(JSON.stringify(failed.arguments)), sha(JSON.stringify(original.arguments)));
  assert.deepEqual(
    { ...failed, arguments: undefined },
    { ...original, arguments: undefined, status: 'failed', error: 'client_tool_abandoned' },
  );
});

test('acp bridge: singleton cancellation rejects a same-size change to the written step', async (t) => {
  const s = await acpSetup();
  t.after(() => s.cleanup());
  const live = liveCallerRun(t, s);
  const first = await chat(s, { messages: [user(script([[edit('a.ts')]]))] });
  assert.equal(first.statusCode, 200, first.body);
  const id = String(first.headers['x-run-id']);
  await waitFor(() => s.store.approvals(id).length === 1);
  const [action] = s.store.approvals(id);
  assert.ok(action);
  const original = s.store.getStep(action.stepId);
  const db = s.store.db;
  db.exec(`CREATE TEMP TRIGGER alter_cancelled_step AFTER UPDATE ON steps
    WHEN json_extract(NEW.payload,'$.error')='client_tool_abandoned'
    BEGIN UPDATE steps SET payload=json_set(NEW.payload,'$.arguments.path','b.ts') WHERE id=NEW.id; END`);
  const cancel = () =>
    abandonCallerTool(s.store, live(), action.detail.relay_call_id, AbortSignal.timeout(5_000));
  try {
    await assert.rejects(cancel(), { code: 'persistence_failed' });
    assert.deepEqual(s.store.getStep(action.stepId), original);
    assert.deepEqual(s.store.approvals(id), [action]);
    assert.ok(!eventTypes(s, id).includes('tool.failed'));
  } finally {
    db.exec('DROP TRIGGER alter_cancelled_step');
  }
  await cancel();
  assert.equal(s.store.getStep(action.stepId)?.status, 'failed');
  assert.equal(s.store.approvals(id)[0]?.status, 'expired');
  assert.equal(eventTypes(s, id).filter((type) => type === 'tool.failed').length, 1);
});

test('acp bridge: a legacy expired action still finishes its separately pending step', async () => {
  const s = await acpSetup();
  try {
    const first = await chat(s, { messages: [user(script([[edit()]]))] });
    assert.equal(first.statusCode, 200, first.body);
    const id = String(first.headers['x-run-id']);
    const pending = s.store.approvals(id)[0]!;
    s.store.checkpointActions(
      s.store.run(id),
      [{ ...pending, status: 'expired', response: { abandoned: true } }],
      [],
    );
    const final = await s.kernel.wait(id, false, AbortSignal.timeout(10_000));
    assert.equal(final.status, 'completed');
    assert.equal(s.store.getStep(pending.stepId)?.error, 'client_tool_abandoned');
    assert.equal(
      s.store
        .history(id)
        .filter((event) => event.type === 'tool.failed' && event.data.step_id === pending.stepId)
        .length,
      1,
    );
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: an unconfirmed cancellation does not keep the local relay alive after a run stop', async (t) => {
  const s = await acpSetup({ approvalTimeoutMs: 60_000 });
  t.after(() => s.cleanup());
  const gate = path.join(s.dir, 'disconnect-without-readback');
  const first = await chat(s, {
    messages: [
      user(script([[edit('a.ts'), edit('b.ts')]], { disconnectWhenFile: gate, holdMs: 30_000 })),
    ],
  });
  assert.equal(first.statusCode, 200, first.body);
  const id = String(first.headers['x-run-id']);
  await waitFor(() => s.store.approvals(id).length === 2);
  const db = s.store.db;
  const exec = db.exec.bind(db);
  const prepare = s.store.prepare.bind(s.store);
  let touched = false,
    lost = false,
    readable = false;
  db.function('mark_stop_abandon', () => {
    touched = true;
    return 1;
  });
  db.exec(`CREATE TEMP TRIGGER stop_abandon_ack AFTER UPDATE ON approvals
    WHEN json_extract(NEW.payload,'$.response.abandoned')=1
      AND json_extract(OLD.payload,'$.status')='pending'
    BEGIN SELECT mark_stop_abandon(); END`);
  t.mock.method(db, 'exec', (sql: string) => {
    exec(sql);
    if (sql === 'COMMIT' && touched && !lost) {
      lost = true;
      touched = false;
      throw Object.assign(new Error('fixture lost the cancellation commit acknowledgement'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 10,
      });
    }
    if (sql === 'ROLLBACK') touched = false;
  });
  t.mock.method(s.store, 'prepare', (sql: string) => {
    if (lost && !readable && sql.startsWith('SELECT 1 AS terminal_confirmed'))
      throw new Error('fixture cannot read the cancellation receipt yet');
    return prepare(sql);
  });
  try {
    await writeFile(gate, '');
    await waitFor(() => s.store.terminalPublications.issue(id)?.boundary === 'caller');
    const held = s.store.terminalPublications.issue(id)!;
    const stopped = await s.request('POST', `/v1/responses/${id}/cancel`);
    assert.equal(stopped.statusCode, 409, stopped.body);
    assert.equal(stopped.json().error.code, 'effect_outcome_unknown');
    await assertClean(s, id);
    assert.equal(
      s.store.terminalPublications.issue(id),
      held,
      'stopping the relay must not discard readback',
    );
    assert.ok(!eventTypes(s, id).includes('response.completed'));
    readable = true;
    assert.equal(await held.settlement, 'committed');
    const final = await s.kernel.wait(id, false, AbortSignal.timeout(5_000));
    assert.notEqual(final.status, 'completed');
    assert.equal(s.store.approvals(id).filter((a) => a.status === 'expired').length, 2);
  } finally {
    readable = true;
  }
});

test('acp bridge: a single cancellation arriving before durable opening keeps the sibling live', async (t) => {
  const s = await acpSetup();
  t.after(() => s.cleanup());
  const cancelFile = path.join(s.dir, 'cancel-one');
  const releaseOpen = Promise.withResolvers<void>();
  let beforeOpen = false,
    cancelSeen = false;
  const open = s.store.openApproval.bind(s.store);
  t.mock.method(s.store, 'openApproval', (...args: Parameters<typeof open>) => {
    if ((args[1].detail.arguments as { path?: string } | undefined)?.path !== 'cancel.ts')
      return open(...args);
    beforeOpen = true;
    return releaseOpen.promise.then(() => open(...args));
  });
  const execute = s.runtime.execute.bind(s.runtime);
  t.mock.method(s.runtime, 'execute', (...[work, signal, emit]: Parameters<typeof execute>) =>
    execute(work, signal, (event) => {
      if (event.type === 'client_tool' && event.data.abandoned === true) cancelSeen = true;
      return emit(event);
    }),
  );
  const messages = [
    user(script([[{ ...edit('cancel.ts'), cancelWhenFile: cancelFile }, edit('keep.ts')]])),
  ];
  const first = chat(s, { messages });
  try {
    await waitFor(() => beforeOpen);
    const response = await first;
    assert.equal(response.statusCode, 200, response.body);
    const id = String(response.headers['x-run-id']);
    assert.equal(s.store.approvals(id).length, 1);
    await writeFile(cancelFile, '');
    await waitFor(() => cancelSeen);
    assert.equal(
      s.store.approvals(id).length,
      1,
      'cancel arrived before the first call was recorded',
    );
    releaseOpen.resolve();

    const actionPath = (a: ReturnType<typeof s.store.approvals>[number]) =>
      (a.detail.arguments as { path: string }).path;
    const action = (path: string) => s.store.approvals(id).find((a) => actionPath(a) === path);
    const cancelledStep = () =>
      s.store.steps(id).find((step) => step.id === action('cancel.ts')?.stepId);
    await waitFor(
      () =>
        action('cancel.ts')?.status === 'expired' &&
        cancelledStep()?.error === 'client_tool_abandoned',
    );
    assert.equal(action('cancel.ts')?.response?.abandoned, true);
    const sibling = action('keep.ts')!;
    assert.equal(sibling.status, 'pending');
    const end = await chat(s, {
      messages: [
        ...messages,
        assistantCalls([sibling]),
        toolMessage(sibling.id, 'sibling finished'),
      ],
    });
    assert.equal(end.statusCode, 200, end.body);
    assert.equal(end.headers['x-run-id'], id);
    assert.match(
      end.json().choices[0].message.content,
      /edit-file=ERROR\(cancelled\); edit-file=sibling finished/,
    );
    assert.equal(
      (await fixtureLog(s, id)).filter((line) => line.startsWith('relay-pid:')).length,
      1,
    );
    await assertClean(s, id);
  } finally {
    releaseOpen.resolve();
    await first;
  }
});

test('acp bridge: a single call becomes tool_calls; the reply reaches the agent over MCP', async () => {
  const s = await acpSetup();
  try {
    const first = await chat(s, { messages: [user(script([[edit()]]))] });
    assert.equal(first.statusCode, 200, first.body);
    const runId = first.headers['x-run-id'] as string;
    const choice = first.json().choices[0];
    assert.equal(choice.finish_reason, 'tool_calls');
    assert.equal(choice.message.content, null);
    const [call] = choice.message.tool_calls;
    assert.match(call.id, /^call_/);
    assert.deepEqual(call.function, { name: 'edit-file', arguments: '{"path":"a.ts"}' });
    const run = s.store.run(runId);
    assert.equal(run.status, 'requires_action');
    assert.equal(run.checkpoint.suspension, undefined, 'waiting in process, not parked');
    assert.deepEqual(run.checkpoint.bridge?.delivered, 0);
    const awaiting = s.store.history(runId).filter((e) => e.type === 'run.awaiting_caller');
    assert.deepEqual(
      awaiting.map((e) => e.data),
      [{ approval_ids: [call.id] }],
    );

    // 交给智能体的 mcpServers：一个 stdio 条目，服务名 oaa-caller，命令是 oaa mcp-relay。
    const lines = await fixtureLog(s, runId);
    const [server] = JSON.parse(lines.find((l) => l.startsWith('session/new:'))!.slice(12));
    assert.equal(server.name, 'oaa-caller');
    assert.equal(server.command, process.execPath);
    assert.deepEqual(server.args.slice(1, 3), ['mcp-relay', '--socket']);
    assert.equal(server.args[4], '--token-file');
    assert.deepEqual(server.env, []);
    if (process.platform === 'win32') {
      // Windows: a named pipe (no file, no mode bits); the token file is what authenticates.
      assert.match(server.args[3], /^\\\\\.\\pipe\\oaa-relay-[0-9a-f]{32}$/);
    } else {
      assert.equal(statSync(server.args[3]).mode & 0o777, 0o600, 'socket 0600');
      assert.equal(statSync(server.args[5]).mode & 0o777, 0o600, 'token 0600');
      assert.equal(statSync(path.dirname(server.args[3])).mode & 0o777, 0o700, 'dir 0700');
    }
    const tools = JSON.parse(lines.find((l) => l.startsWith('tools:'))!.slice(6));
    assert.deepEqual(tools, [
      { name: 'edit-file', description: 'Edit a file.', inputSchema: EDIT_SCHEMA },
      { name: 'lint', inputSchema: { type: 'object', properties: {} } },
    ]);

    const second = await chat(s, {
      messages: [user('x'), assistantCalls([call]), toolMessage(call.id, 'patched')],
    });
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.headers['x-run-id'], runId, 'same run continues');
    assert.equal(second.json().choices[0].finish_reason, 'stop');
    assert.equal(second.json().choices[0].message.content, 'Results: edit-file=patched');
    const final = s.store.run(runId);
    assert.equal(final.status, 'completed');
    const step = s.store.steps(runId).find((x) => x.name === 'edit-file')!;
    assert.deepEqual(
      [step.status, step.effect, step.result?.value],
      ['completed', 'unknown', 'patched'],
    );
    assert.equal(s.store.approvals(runId)[0]!.status, 'approved');
    const sequence = 'created in_progress progress queued requires_action awaiting_caller resolved';
    assert.deepEqual(
      eventTypes(s, runId).map((t) => t.split('.').pop()),
      [
        ...sequence.split(' '),
        'completed',
        'added',
        'added',
        'delta',
        'done',
        'done',
        'done',
        'completed',
      ],
    );
    await assertClean(s, runId);
  } finally {
    await s.cleanup();
  }
});

for (const rollback of [false, true])
  test(
    'the live MCP relay waits for its caller step and pending action to open together (rollback=' +
      rollback +
      ')',
    async (t) => {
      const s = await acpSetup({ approvalTimeoutMs: 60000 });
      t.after(() => s.cleanup());
      const db = s.store.db,
        exec = db.exec.bind(db),
        prepare = s.store.prepare.bind(s.store),
        messages = [user(script([[edit()]]))];
      let armed = false,
        lost = false,
        readable = false;
      const io = () =>
        Object.assign(Error('fixture: caller opening acknowledgement unavailable'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      db.function('open_caller', () => {
        if (!lost) armed = true;
        return 1;
      });
      db.exec(
        "CREATE TEMP TRIGGER caller_open AFTER INSERT ON events WHEN NEW.type='run.requires_action' AND json_extract(NEW.payload,'$.approval.kind')='client_tool' BEGIN SELECT open_caller(); END",
      );
      t.mock.method(db, 'exec', (sql: string) => {
        if (sql !== 'COMMIT' || !armed) return exec(sql);
        armed = false;
        lost = true;
        exec(rollback ? 'ROLLBACK' : sql);
        throw io();
      });
      t.mock.method(s.store, 'prepare', (sql: string) => {
        if (lost && !readable && sql.startsWith('SELECT 1 AS opening_confirmed')) throw io();
        return prepare(sql);
      });
      const first = await chat(s, { messages });
      assert.ok(lost);
      assert.equal(first.statusCode, 409, first.body);
      const id = String(first.json().error.run_id);
      assert.equal(eventTypes(s, id).includes('run.awaiting_caller'), false);
      assert.equal(
        s.store.steps(id).filter((x) => x.name === 'edit-file').length,
        rollback ? 0 : 1,
      );
      assert.equal(s.store.approvals(id).length, rollback ? 0 : 1);
      assert.equal((await s.request('GET', '/v1/runs/' + id + '/actions')).statusCode, 409);
      readable = true;
      await waitFor(() => eventTypes(s, id).includes('run.awaiting_caller'), 8000);
      const a = s.store.approvals(id)[0]!;
      const done = await chat(s, {
        messages: [...messages, assistantCalls([a]), toolMessage(a.id, 'opened once')],
      });
      assert.equal(done.statusCode, 200, done.body);
      assert.match(done.json().choices[0].message.content, /edit-file=opened once/);
      assert.equal(
        s.store.history(id).filter((e) => e.type === 'tool.queued' && e.data.tool === 'edit-file')
          .length,
        1,
      );
      assert.equal(s.store.history(id).filter((e) => e.type === 'run.requires_action').length, 1);
      assert.equal(s.store.approvals(id).length, 1);
      await assertClean(s, id);
    },
  );

test('orchestrated ACP execution exposes caller actions on its stage-specific native step and resumes once', async () => {
  const s = await acpSetup();
  try {
    const prior = s.store.bundle('owner', 'agent/caller').agent;
    s.store.publish(
      'owner',
      makeBundle({ ...prior, orchestration: { enabled: true, helpers: [] } }),
    );
    const messages = [user(script([[edit()]]))];
    const first = await chat(s, { messages });
    assert.equal(first.statusCode, 200, first.body);
    const choice = first.json().choices[0];
    assert.equal(choice.finish_reason, 'tool_calls');
    const call = choice.message.tool_calls[0];
    const second = await chat(s, {
      messages: [...messages, choice.message, toolMessage(call.id, 'stage-tool-result')],
    });
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.headers['x-run-id'], first.headers['x-run-id']);
    assert.equal(second.json().choices[0].finish_reason, 'stop');
    assert.match(second.body, /stage-tool-result/);
    const run = s.store.run(String(first.headers['x-run-id']));
    assert.equal(run.checkpoint.orchestration?.used, 1);
    await assertClean(s, run.id);
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: parallel calls are announced once; sequential calls come one reply at a time', async () => {
  const s = await acpSetup();
  try {
    const first = await chat(s, { messages: [user(script([[edit(), lint]]))] });
    const runId = first.headers['x-run-id'] as string;
    const calls = first.json().choices[0].message.tool_calls;
    assert.deepEqual(calls.map((c: { function: { name: string } }) => c.function.name).sort(), [
      'edit-file',
      'lint',
    ]);
    const awaiting = s.store.history(runId).filter((e) => e.type === 'run.awaiting_caller');
    assert.equal(awaiting.length, 1, 'one announcement for calls that arrived together');
    assert.equal((awaiting[0]!.data.approval_ids as string[]).length, 2);
    const done = await chat(s, {
      messages: [
        user('x'),
        assistantCalls(calls),
        ...calls.map((c: { id: string; function: { name: string } }) =>
          toolMessage(c.id, `ok-${c.function.name}`),
        ),
      ],
    });
    assert.equal(done.headers['x-run-id'], runId);
    assert.equal(
      done.json().choices[0].message.content,
      'Results: edit-file=ok-edit-file; lint=ok-lint',
    );
    await assertClean(s, runId);

    const seq = await chat(s, { messages: [user(script([[edit('b.ts')], [lint]]))] });
    const seqRun = seq.headers['x-run-id'] as string;
    const [a] = seq.json().choices[0].message.tool_calls;
    assert.equal(a.function.name, 'edit-file');
    const next = await chat(s, {
      messages: [user('x'), assistantCalls([a]), toolMessage(a.id, 'one')],
    });
    assert.equal(next.headers['x-run-id'], seqRun);
    assert.equal(next.json().choices[0].finish_reason, 'tool_calls');
    const [b] = next.json().choices[0].message.tool_calls;
    assert.equal(b.function.name, 'lint');
    const last = await chat(s, {
      messages: [user('x'), assistantCalls([b]), toolMessage(b.id, 'two')],
    });
    assert.equal(last.json().choices[0].message.content, 'Results: edit-file=one; lint=two');
    assert.equal(s.store.allRuns().length, 2);
    await assertClean(s, seqRun);
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: streamed Chat hands off with tool_calls frames and resumes with text', async () => {
  const s = await acpSetup();
  try {
    const first = await chat(s, {
      stream: true,
      messages: [user(script([[edit()]], { before: 'Working.' }))],
    });
    assert.equal(first.statusCode, 200, first.body);
    const runId = first.headers['x-run-id'] as string;
    const one = frames(first.body);
    const call = one[2].choices[0].delta.tool_calls[0];
    assert.match(call.id, /^call_/);
    assert.deepEqual(
      one.map((f) => (f === '[DONE]' ? f : [f.choices[0].delta, f.choices[0].finish_reason])),
      [
        [{ role: 'assistant', content: '' }, null],
        [{ content: 'Working.' }, null],
        [
          {
            tool_calls: [
              {
                index: 0,
                id: call.id,
                type: 'function',
                function: { name: 'edit-file', arguments: '{"path":"a.ts"}' },
              },
            ],
          },
          null,
        ],
        [{}, 'tool_calls'],
        '[DONE]',
      ],
    );
    const second = await chat(s, {
      stream: true,
      messages: [user('x'), assistantCalls([call]), toolMessage(call.id, 'patched')],
    });
    assert.equal(second.headers['x-run-id'], runId);
    assert.deepEqual(
      frames(second.body).map((f) =>
        f === '[DONE]' ? f : [f.choices[0].delta, f.choices[0].finish_reason],
      ),
      [
        [{ role: 'assistant', content: '' }, null],
        [{ content: 'Results: edit-file=patched' }, null],
        [{}, 'stop'],
        '[DONE]',
      ],
    );
    assert.deepEqual(
      s.store.run(runId).output.map((m) => m.text),
      ['Working.', 'Results: edit-file=patched'],
    );
    await assertClean(s, runId);
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: Responses and Claude Messages each hand off and continue', async () => {
  const s = await acpSetup();
  try {
    const respTools = [{ type: 'function', name: 'edit-file', parameters: EDIT_SCHEMA }];
    const r1 = await post(s, '/v1/compat/responses', {
      tools: respTools,
      input: script([[edit()]]),
    });
    assert.equal(r1.statusCode, 200, r1.body);
    const runId = r1.headers['x-run-id'] as string;
    assert.equal(r1.json().metadata['oaa.status'], 'requires_action');
    const fc = r1.json().output.find((o: { type: string }) => o.type === 'function_call');
    assert.deepEqual([fc.name, fc.arguments], ['edit-file', '{"path":"a.ts"}']);
    const r2 = await post(s, '/v1/compat/responses', {
      tools: respTools,
      previous_response_id: runId,
      input: [{ type: 'function_call_output', call_id: fc.call_id, output: 'R' }],
    });
    assert.equal(r2.headers['x-run-id'], runId);
    assert.deepEqual(
      r2.json().output.map((o: { content: { text: string }[] }) => o.content[0]!.text),
      ['Results: edit-file=R'],
    );
    await assertClean(s, runId);

    const claudeTools = [{ name: 'edit-file', input_schema: EDIT_SCHEMA }];
    const c1 = await post(s, '/v1/compat/messages', {
      max_tokens: 256,
      tools: claudeTools,
      messages: [user(script([[edit()]]))],
    });
    assert.equal(c1.statusCode, 200, c1.body);
    const claudeRun = c1.headers['x-run-id'] as string;
    assert.equal(c1.json().stop_reason, 'tool_use');
    const use = c1.json().content.find((b: { type: string }) => b.type === 'tool_use');
    assert.deepEqual([use.name, use.input], ['edit-file', { path: 'a.ts' }]);
    const c2 = await post(s, '/v1/compat/messages', {
      max_tokens: 256,
      tools: claudeTools,
      messages: [
        user('x'),
        { role: 'assistant', content: [use] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: 'C' }] },
      ],
    });
    assert.equal(c2.headers['x-run-id'], claudeRun);
    assert.equal(c2.json().stop_reason, 'end_turn');
    assert.equal(c2.json().content[0].text, 'Results: edit-file=C');
    await assertClean(s, claudeRun);
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: a timeout or a cancel ends the run and stops the agent and the relay', async () => {
  for (const mode of ['timeout', 'cancel'] as const) {
    const s = await acpSetup(mode === 'timeout' ? { approvalTimeoutMs: 1_500 } : {});
    try {
      const first = await chat(s, { messages: [user(script([[edit()]]))] });
      const runId = first.headers['x-run-id'] as string;
      assert.equal(first.json().choices[0].finish_reason, 'tool_calls');
      if (mode === 'cancel')
        assert.equal((await s.request('POST', `/v1/responses/${runId}/cancel`)).statusCode, 200);
      const final = await s.kernel.wait(runId);
      if (mode === 'timeout')
        assert.deepEqual([final.status, final.error?.code], ['failed', 'client_tool_timeout']);
      else assert.equal(final.status, 'interrupted');
      assert.equal(s.store.approvals(runId)[0]!.status, 'expired');
      if (mode === 'cancel')
        await waitFor(async () => (await fixtureLog(s, runId)).includes('cancel-acknowledged'));
      await assertClean(s, runId);
    } finally {
      await s.cleanup();
    }
  }
});

test('acp bridge: another caller cannot continue; a repeated reply reattaches to the same run', async () => {
  const s = await acpSetup();
  try {
    const first = await chat(s, { messages: [user(script([[edit()]]))] });
    const runId = first.headers['x-run-id'] as string;
    const [call] = first.json().choices[0].message.tool_calls;
    const other = {
      name: 'other',
      owner: 'owner',
      keyId: 'key_other',
      agents: ['*'],
      scopes: ['invoke', 'read'],
    };
    assert.equal(
      s.kernel.resolveClientTools(other, [{ call_id: call.id, output: 'stolen' }]),
      undefined,
    );
    assert.equal(s.store.getApproval(call.id, 'owner').status, 'pending');
    const reply = { messages: [user('x'), assistantCalls([call]), toolMessage(call.id, 'ok')] };
    const done = await chat(s, reply);
    assert.equal(done.json().choices[0].message.content, 'Results: edit-file=ok');
    const again = await chat(s, reply);
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.headers['x-run-id'], runId, 'the retry reattaches');
    assert.equal(again.json().choices[0].message.content, 'Results: edit-file=ok');
    assert.equal(s.store.allRuns().length, 1);
    assert.equal(s.store.steps(runId).find((x) => x.name === 'edit-file')!.result?.value, 'ok');
    await assertClean(s, runId);
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: invalid arguments and unknown names return isError to the agent', async () => {
  const s = await acpSetup();
  try {
    const r = await chat(s, {
      messages: [
        user(script([[{ name: 'edit-file', arguments: { path: 7 } }], [{ name: 'nope' }]])),
      ],
    });
    assert.equal(r.statusCode, 200, r.body);
    const runId = r.headers['x-run-id'] as string;
    assert.equal(r.json().choices[0].finish_reason, 'stop');
    const text = r.json().choices[0].message.content as string;
    assert.match(text, /edit-file=ERROR\(invalid_arguments/);
    assert.match(text, /nope=ERROR\(Unknown caller tool 'nope'/);
    assert.equal(s.store.run(runId).status, 'completed');
    assert.equal(s.store.approvals(runId).length, 0, 'no pending action was created');
    await assertClean(s, runId);
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: without tools or without bridge the agent still gets mcpServers: []', async () => {
  const s = await acpSetup();
  try {
    const plain = await s.request(
      'POST',
      '/v1/compat/chat/completions',
      { model: 'agent/caller', messages: [user('hello')] },
      token,
      BRIDGE,
    );
    const managed = await chat(
      s,
      { messages: [user(script([[edit()]]))] },
      { 'x-oaa-client-tools': 'managed' },
    );
    assert.equal(managed.headers['x-oaa-client-tools'], 'ignored');
    for (const r of [plain, managed]) {
      assert.equal(r.statusCode, 200, r.body);
      const runId = r.headers['x-run-id'] as string;
      assert.equal(r.json().choices[0].message.content, 'No caller tools.');
      assert.equal(s.store.run(runId).checkpoint.bridge, undefined);
      assert.ok((await fixtureLog(s, runId)).includes('session/new:[]'));
    }
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: with no mode chosen an ACP agent is bridged on the compat and the default endpoints', async () => {
  const s = await acpSetup();
  try {
    const compat = await chat(s, { messages: [user(script([[edit()]]))] }, {});
    assert.equal(compat.statusCode, 200, compat.body);
    assert.equal(compat.headers['x-oaa-client-tools'], 'bridge');
    assert.equal(compat.json().choices[0].finish_reason, 'tool_calls');
    // The default (strict) endpoint hands the tools over as well, instead of refusing them.
    const strict = await s.request(
      'POST',
      '/v1/chat/completions',
      { model: 'agent/caller', tools: [EDIT, LINT], messages: [user(script([[edit()]]))] },
      token,
    );
    assert.equal(strict.statusCode, 200, strict.body);
    assert.equal(strict.headers['x-oaa-client-tools'], 'bridge');
    assert.equal(strict.json().choices[0].finish_reason, 'tool_calls');
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: a gateway shutdown interrupts the waiting run instead of keeping it parked', async () => {
  const s = await acpSetup();
  try {
    const first = await chat(s, { messages: [user(script([[edit()]]))] });
    const runId = first.headers['x-run-id'] as string;
    assert.equal(s.store.awaitingCaller(runId), true);
    assert.equal(s.store.run(runId).checkpoint.suspension, undefined);
    await s.kernel.close();
    const run = s.store.run(runId);
    assert.equal(run.status, 'interrupted');
    assert.equal(s.store.approvals(runId)[0]!.status, 'expired');
    await assertClean(s, runId);
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: recovery after a crash interrupts a run that was waiting in process', async () => {
  const s = await acpSetup();
  try {
    const first = await chat(s, { messages: [user(script([[edit()]]))] });
    const runId = first.headers['x-run-id'] as string;
    assert.equal(s.store.awaitingCaller(runId), true);
    // 网关崩溃后重启时 store.recover() 读到的就是这个状态：没有 suspension，不能当作停车保留。
    s.store.recover();
    assert.equal(s.store.run(runId).status, 'interrupted');
    assert.equal(s.store.run(runId).error?.code, 'gateway_restarted');
    assert.equal(s.store.approvals(runId)[0]!.status, 'expired');
    await s.kernel.close();
    await assertClean(s, runId);
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: workers that did not declare client-tools-v1 never receive caller tools', async () => {
  const s = await acpSetup();
  try {
    const original = s.runtime.advertisement.bind(s.runtime);
    s.runtime.advertisement = () => {
      const a = original();
      delete a.execution!.clientTools;
      return a;
    };
    s.store.publish(
      'owner',
      makeBundle(agent({ id: 'agent/kernel', tools: [builtin('list_files')] })),
    );
    for (const model of ['agent/caller', 'agent/kernel']) {
      const r = await chat(s, { model, messages: [user(script([[edit()]]))] });
      assert.equal(r.statusCode, 400, r.body);
      assert.equal(r.json().error.code, 'client_tools_bridge_unsupported', model);
    }
    assert.equal(s.store.allRuns().length, 0);

    // 远端执行机器：网关没有提供 client-tools-v1 时不发送 clientTools 声明。
    const full = original().execution!;
    assert.ok(full.clientTools?.native.includes('adapter/caller'));
    assert.ok(full.clientTools?.native.includes('kernel'));
    const negotiated = { byok: true, sandbox: true, providerState: true };
    assert.equal(advertisedExecution(full, negotiated)!.clientTools, undefined);
    assert.deepEqual(
      advertisedExecution(full, { ...negotiated, clientTools: true })!.clientTools,
      full.clientTools,
    );
    // 放置：带 clientTools 的任务不会放到没有声明的执行机器上。
    const acp = agent({ id: 'agent/caller', engine: 'adapter/caller', model: 'default' });
    const node = {
      credential: { nodeId: 'old', owner: 'owner', token: 't', capabilities: ['*'], agents: ['*'] },
      advertisement: {
        ...original(),
        nodeId: 'old',
        execution: { ...full, clientTools: undefined },
      },
    };
    const work = {
      kind: 'native' as const,
      agent: acp,
      input: 'x',
      context: { runId: 'r', sessionId: 's', owner: 'owner', digest: 'd', files: [] },
      clientTools: [{ name: 'lint', parameters: { type: 'object' } }],
    };
    assert.ok(workPlacement(work, acp, node).some((r) => r.code === 'client_tools_unsupported'));
    const { clientTools: _drop, ...plainWork } = work;
    assert.ok(
      !workPlacement(plainWork, acp, node).some((r) => r.code === 'client_tools_unsupported'),
    );

    assert.ok(GATEWAY_FEATURES.includes('harness-bridge-acp-v1'));
    assert.equal(conversionProfile('adapter/caller', s.runtime.config).client_tools, 'bridge');
  } finally {
    await s.cleanup();
  }
});

test('mcp-relay: a wrong token cannot connect; close() removes the socket and token', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oaa-relay-test-'));
  try {
    const events: WorkEvent[] = [];
    const relay = await openCallerRelay(
      dir,
      [{ name: 'lint', parameters: { type: 'object' } }],
      async (event) => {
        events.push(event);
        return { output: 'x' };
      },
    );
    const [cli, , , socketPath, , tokenPath] = relay.server.args as [string, ...string[]];
    const wrong = path.join(dir, 'wrong-token');
    await writeFile(wrong, 'not-the-token');
    const child = spawn(
      process.execPath,
      [cli, 'mcp-relay', '--socket', socketPath!, '--token-file', wrong],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout.on('data', (c) => (stdout += c));
    const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    assert.notEqual(code, 0);
    assert.equal(stdout, '', 'nothing on the protocol channel');
    assert.equal(events.length, 0);
    assert.ok(existsSync(socketPath!) && existsSync(tokenPath!));
    await relay.close();
    assert.equal(existsSync(socketPath!), false);
    assert.equal(existsSync(tokenPath!), false);
    assert.equal(existsSync(relay.dir), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('acp bridge: a permission request for a relay tool is allowed without an owner approval', async () => {
  const s = await acpSetup();
  try {
    const permission = { title: 'Run mcp_oaa-caller_<name>' };
    const first = await chat(s, { messages: [user(script([[edit()]], { permission }))] });
    assert.equal(first.statusCode, 200, first.body);
    const runId = first.headers['x-run-id'] as string;
    assert.equal(first.json().choices[0].finish_reason, 'tool_calls');
    const approvals = s.store.approvals(runId);
    assert.deepEqual(
      approvals.map((a) => a.kind),
      ['client_tool'],
      'no owner approval for a caller tool',
    );
    const progress = s.store
      .history(runId)
      .filter((e) => e.type === 'tool.progress' && e.data.event === 'permission_auto_allowed');
    assert.equal(progress.length, 1);
    assert.equal(progress[0]!.data.tool, 'edit-file');
    const [call] = first.json().choices[0].message.tool_calls;
    const second = await chat(s, {
      messages: [user('x'), assistantCalls([call]), toolMessage(call.id, 'patched')],
    });
    assert.equal(second.json().choices[0].message.content, 'Results: edit-file=patched');
    assert.ok(
      (await fixtureLog(s, runId)).includes(
        'permission:edit-file:{"outcome":"selected","optionId":"allow"}',
      ),
    );
    await assertClean(s, runId);
  } finally {
    await s.cleanup();
  }
});

test('acp bridge: a permission request without the relay name still goes to the owner', async () => {
  const s = await acpSetup({ approvalTimeoutMs: 1_500 });
  try {
    const permission = { title: 'Run <name>' };
    const first = await chat(s, { messages: [user(script([[edit()]], { permission }))] });
    const runId = first.headers['x-run-id'] as string;
    await waitFor(() => s.store.approvals(runId).length > 0, 10_000);
    const approvals = s.store.approvals(runId);
    assert.deepEqual(
      approvals.map((a) => a.kind),
      ['native'],
      first.body,
    );
    assert.ok(
      !s.store.history(runId).some((e) => e.data?.event === 'permission_auto_allowed'),
      'not auto-allowed',
    );
    await s.request('POST', `/v1/responses/${runId}/cancel`);
    await s.kernel.wait(runId);
  } finally {
    await s.cleanup();
  }
});

test('callerToolPermission: only relay-provided tools in a bridged turn are recognised', () => {
  const tools = ['get_secret_number', 'edit-file'];
  const call = (title: string, rawInput: unknown = { reason: 'x' }) => ({
    toolCallId: 't1',
    title,
    kind: 'other',
    rawInput,
  });
  const cases: [string, unknown, string[], string | null][] = [
    ['Qoder 标题', call('get_secret_number (oaa-caller)'), tools, 'get_secret_number'],
    ['mcp_ 前缀标题', call('Run mcp_oaa-caller_get_secret_number'), tools, 'get_secret_number'],
    ['服务名大写', call('Run MCP_OAA-CALLER_edit-file'), tools, 'edit-file'],
    [
      '服务名只在 rawInput',
      call('get_secret_number', { server: 'oaa-caller', tool: 'get_secret_number' }),
      tools,
      'get_secret_number',
    ],
    ['只有工具名没有服务名', call('get_secret_number'), tools, null],
    ['有服务名但工具不在清单', call('rm_rf (oaa-caller)'), tools, null],
    ['工具名只是某个词的一部分', call('get_secret_number_v2 (oaa-caller)'), tools, null],
    ['非桥接回合', call('get_secret_number (oaa-caller)'), [], null],
    ['没有标题', { toolCallId: 't1', rawInput: { server: 'oaa-caller' } }, tools, null],
  ];
  for (const [label, toolCall, names, expected] of cases)
    assert.equal(callerToolPermission(toolCall, names), expected, label);
});

/**
 * 计时器比墙上时钟早到（`setTimeout` 走单调时钟，`Date.now()` 走墙上时钟，二者相差约 1 ms
 * 就会出现，墙上时钟被校时往回拨时更多）：等待不能就此停住，要重新计时到真正过期。这里把
 * `Date.now()` 在临到期前往回拨 400 ms，让计时器必然「早到」。修正前运行一直挂着，直到假智能体自己的
 * 600 秒 MCP 调用超时后以 completed 结束。
 */
test('acp bridge: a timer firing before the wall-clock deadline still times out', async () => {
  for (const permission of [undefined, { title: 'Run <name>' }]) {
    const s = await acpSetup({ approvalTimeoutMs: 1_000 });
    const realNow = Date.now;
    try {
      const extra = permission ? { permission } : {};
      // 权限请求不交给调用方，请求要等到运行结束才返回：不等它，直接从存储里找运行。
      const first = chat(s, { messages: [user(script([[edit()]], extra))] });
      await waitFor(() => s.store.allRuns().some((r) => s.store.approvals(r.id).length), 10_000);
      const runId = s.store.allRuns()[0]!.id;
      // 等待早已开始计时；临到期前把时钟往回拨，计时器按原定时刻触发时就比 `Date.now()` 早。
      const { expiresAt } = s.store.approvals(runId)[0]!;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt - realNow() - 200)));
      Date.now = () => realNow() - 400;
      const final = await Promise.race([
        s.kernel.wait(runId),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('the wait never ended')), 8_000).unref(),
        ),
      ]);
      Date.now = realNow;
      await first;
      const code = permission ? 'approval_expired' : 'client_tool_timeout';
      assert.deepEqual([final.status, final.error?.code], ['failed', code]);
      assert.equal(s.store.approvals(runId)[0]!.status, 'expired');
    } finally {
      Date.now = realNow;
      await s.cleanup();
    }
  }
});
