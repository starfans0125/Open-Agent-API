import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ModelResult } from '../src/core/contracts.js';
import { LIMITS } from '../src/core/limits.js';
import { sha } from '../src/core/util.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { captureModelAnswer } from '../src/kernel/model-answer.js';
import {
  modelContextWitness,
  prepareToolPlan,
  type ToolPlanMessage,
} from '../src/kernel/model-context.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, setup, token, waitFor } from './helpers.js';

type Options = {
  caller?: boolean;
  finalOnly?: boolean;
  maxTurns?: number;
  maxTokens?: number;
  unknownUsage?: boolean;
};
async function parked(t: TestContext, options: Options = {}) {
  const call = { id: 'proposal', name: options.caller ? 'inspect' : 'list_files', arguments: {} };
  const answer = { text: 'Received the report.', calls: [call] };
  let turns = 0,
    system = '',
    toolDispatches = 0;
  const s = await setup(
    new FixtureModel((_a, messages) => {
      if (++turns === 1) {
        system = messages[0]!.content;
        return { calls: ['a', 'b'].map((id) => ({ id, name: 'inspect', arguments: {} })) };
      }
      if (options.finalOnly) return { text: 'A final answer needs no tool replies.' };
      return turns === 2
        ? { ...answer, ...(options.unknownUsage ? { usage: null } : {}) }
        : { text: 'done' };
    }),
    { approvalTimeoutMs: 300_000 },
  );
  let replacement: Awaited<ReturnType<typeof createGateway>> | undefined;
  t.after(async () => {
    await replacement?.app.close();
    await s.cleanup();
  });
  const a = agent({ id: 'agent/plan-boundary', tools: [builtin('list_files')] });
  if (options.maxTurns !== undefined) a.limits.maxTurns = options.maxTurns;
  if (options.maxTokens !== undefined) a.limits.maxTotalTokens = options.maxTokens;
  const execute = s.runtime.execute.bind(s.runtime);
  t.mock.method(s.runtime, 'execute', (...args: Parameters<typeof execute>) => {
    if (args[0].kind === 'tool') toolDispatches++;
    return execute(...args);
  });
  s.store.publish('owner', makeBundle(a));
  const first = await s.request(
    'POST',
    '/v1/compat/chat/completions',
    {
      model: a.id,
      messages: [{ role: 'user', content: 'offline fixture' }],
      tools: [
        {
          type: 'function',
          function: { name: 'inspect', parameters: { type: 'object', properties: {} } },
        },
      ],
    },
    token,
    { 'x-oaa-client-tools': 'bridge' },
  );
  assert.equal(first.statusCode, 200);
  const id = String(first.headers['x-run-id']),
    checkpoint = s.store.run(id).checkpoint;
  // This observation rolls back with the transaction; an intermediate tool checkpoint would be visible here.
  s.store.db.exec(`CREATE TEMP TABLE confirmed_turn (id TEXT, status TEXT);
    CREATE TEMP TRIGGER watch_turn AFTER UPDATE OF payload ON main.runs
    WHEN json_extract(NEW.payload,'$.checkpoint.turn') = 2 AND json_extract(OLD.payload,'$.checkpoint.turn') < 2
    BEGIN INSERT INTO confirmed_turn VALUES (NEW.id, NEW.status); END;`);
  const actions: { id: string }[] = first.json().choices[0].message.tool_calls;
  const prefix = [
    { role: 'system', content: system },
    ...checkpoint.messages,
    ...checkpoint.pending!.map((c) => ({ role: 'tool', tool_call_id: c.id, content: '' })),
  ];
  const plan = [
    { role: 'assistant', content: answer.text, tool_calls: answer.calls },
    { role: 'tool', tool_call_id: call.id, content: '' },
  ];
  const floor = Buffer.byteLength(
    JSON.stringify(options.finalOnly ? prefix : [...prefix, ...plan]),
  );
  const principal = s.auth.authenticate('Bearer ' + token);
  return {
    s,
    id,
    call,
    answer,
    principal,
    options,
    get toolDispatches() {
      return toolDispatches;
    },
    async supply(delta: 0 | 1) {
      const room = LIMITS.contextBytes + delta - floor,
        half = Math.floor(room / 2);
      assert.ok(half > 0 && room - half < 1_048_574);
      assert.ok(
        await s.kernel.resolveClientTools(
          principal,
          actions.map((c, i) => ({ call_id: c.id, output: 'x'.repeat(i ? room - half : half) })),
        ),
      );
    },
    wait(status: string) {
      return waitFor(() => {
        const r = s.store.run(id);
        return r.checkpoint.turn === 2 && r.status === status;
      }, 30_000);
    },
    async reopen() {
      await s.app.close();
      const driver = new FixtureModel(() =>
        assert.fail('a recovered caller result must not rerun the model'),
      );
      replacement = await createGateway(
        s.config,
        new WorkerRuntime(s.runtime.config, new Map(), new Map([['fixture', driver]])),
      );
      await replacement.app.ready();
      replacement.kernel.start();
      return { gateway: replacement, driver };
    },
  };
}
type Fixture = Awaited<ReturnType<typeof parked>>;
function checkRefused(f: Fixture, code: string, status: string) {
  const { s, id, options } = f,
    run = s.store.run(id);
  assert.equal(run.status, status);
  assert.equal(run.error?.code, code);
  assert.deepEqual(
    s.store.db
      .prepare('SELECT status FROM confirmed_turn WHERE id=?')
      .all(id)
      .map((r) => r.status),
    [status],
  );
  assert.equal(s.driver.calls, 2);
  assert.equal(run.checkpoint.turn, 2);
  assert.equal(run.usage?.total_tokens, options.unknownUsage ? 15 : 30);
  assert.equal(run.metadata['oaa.usage_complete'], options.unknownUsage ? 'false' : undefined);
  assert.deepEqual(
    run.checkpoint.marks?.map((m) => [m.status, m.calls]),
    [
      ['completed', 2],
      ['completed', 1],
    ],
  );
  assert.deepEqual(
    run.output.map((o) => [o.text, o.status]),
    [[f.answer.text, 'completed']],
  );
  assert.equal(run.checkpoint.pending?.length ?? 0, 0);
  assert.ok(!run.checkpoint.messages.some((m) => m.tool_calls?.some((c) => c.id === f.call.id)));
  assert.deepEqual(
    s.store.steps(id).map((step) => step.status),
    ['completed', 'completed'],
  );
  assert.equal(s.store.approvals(id).length, 2);
  assert.equal(f.toolDispatches, 0);
  assert.equal(
    s.store
      .history(id)
      .filter((e) =>
        ['response.failed', 'response.incomplete', 'response.cancelled'].includes(e.type),
      ).length,
    1,
  );
}

for (const [kind, opts, code, status] of [
  ['published', {}, 'context_limit', 'failed'],
  ['caller', { caller: true }, 'context_limit', 'failed'],
  ['turn allowance', { maxTurns: 2 }, 'turn_limit', 'incomplete'],
  ['token allowance', { maxTokens: 30 }, 'token_budget', 'incomplete'],
  ['unreported usage', { unknownUsage: true }, 'context_limit', 'failed'],
] as const)
  test('a fresh plan whose empty replies exceed context is not dispatched: ' + kind, async (t) => {
    const f = await parked(t, opts);
    await f.supply(1);
    await f.wait(status);
    checkRefused(f, code, status);
  });

for (const mode of ['exact', 'restart', 'detach'] as const)
  test('an admitted caller plan keeps its identity and result: ' + mode, async (t) => {
    const f = await parked(t, { caller: true });
    if (mode === 'detach') {
      const finish = f.s.store.modelTurns.finish.bind(f.s.store.modelTurns);
      t.mock.method(f.s.store.modelTurns, 'finish', (...args: Parameters<typeof finish>) => {
        f.call.name = 'list_files';
        return finish(...args);
      });
    }
    await f.supply(0);
    await f.wait('requires_action');
    const pending = f.s.store.approvals(f.id).find((v) => v.status === 'pending')!;
    assert.equal(pending.detail.tool, 'inspect');
    const resumed = mode === 'restart' ? await f.reopen() : undefined,
      g = resumed?.gateway ?? f.s;
    assert.equal(g.store.getApproval(pending.id, 'owner').status, 'pending');
    const output = resumed ? 'x' : '';
    assert.ok(
      await g.kernel.resolveClientTools(g.auth.authenticate('Bearer ' + token), [
        { call_id: pending.id, output },
      ]),
    );
    await waitFor(() => ['failed', 'completed'].includes(g.store.run(f.id).status), 30_000);
    const run = g.store.run(f.id);
    assert.equal(run.status, resumed ? 'failed' : 'completed');
    assert.equal(run.error?.code, resumed ? 'context_limit' : undefined);
    assert.deepEqual(
      g.store.steps(f.id).map((step) => step.status),
      ['completed', 'completed', 'completed'],
    );
    assert.equal(
      g.store.steps(f.id).find((step) => step.callId === f.call.id)?.result?.value,
      output,
    );
    assert.equal(f.s.driver.calls, resumed ? 2 : 3);
    if (resumed) assert.equal(resumed.driver.calls, 0);
    assert.equal(f.toolDispatches, 0);
  });

test('a final answer at the context limit does not need another model turn', async (t) => {
  const f = await parked(t, { finalOnly: true });
  await f.supply(0);
  await f.wait('completed');
  assert.equal(f.s.driver.calls, 2);
  assert.equal(f.toolDispatches, 0);
});

for (const window of ['after-commit', 'after-rollback', 'superseded'] as const)
  test('rejected plan terminal checkpoint: ' + window, async (t) => {
    const f = await parked(t),
      { s, id } = f;
    const terminal = s.store.checkpointTerminal.bind(s.store);
    let rejecting = false,
      injected = false;
    t.mock.method(s.store, 'checkpointTerminal', (...args: Parameters<typeof terminal>) => {
      rejecting = args[0].id === id && args[0].error?.code === 'context_limit';
      if (rejecting && window === 'superseded' && !injected) {
        injected = true;
        s.store.db
          .prepare(
            "UPDATE runs SET payload=json_set(payload,'$.metadata.fixture_newer','retained') WHERE id=?",
          )
          .run(id);
      }
      return terminal(...args);
    });
    if (window !== 'superseded') {
      const exec = s.store.db.exec.bind(s.store.db);
      t.mock.method(s.store.db, 'exec', (sql: string) => {
        if (rejecting && sql === 'COMMIT' && !injected) {
          injected = true;
          exec(window === 'after-rollback' ? 'ROLLBACK' : sql);
          throw Object.assign(Error('fixture: lost terminal confirmation'), {
            code: 'ERR_SQLITE_ERROR',
            errcode: 10,
          });
        }
        exec(sql);
      });
    }
    await f.supply(1);
    if (window === 'superseded') {
      await waitFor(() => s.store.terminalPublications.issue(id)?.boundary === 'model', 30_000);
      const stored = s.store.run(id);
      assert.equal(stored.metadata.fixture_newer, 'retained');
      assert.equal(stored.status, 'in_progress');
      assert.equal(stored.checkpoint.turn, 1);
      assert.equal(s.store.steps(id).length, 2);
      assert.equal(f.toolDispatches, 0);
    } else {
      await f.wait('failed');
      checkRefused(f, 'context_limit', 'failed');
    }
    assert.ok(injected);
  });

for (const mode of ['shutdown', 'cancel'] as const)
  test('a known refusal races ' + mode + ' without becoming replayable', async (t) => {
    const f = await parked(t);
    let stop: Promise<unknown> | undefined;
    const finish = f.s.store.modelTurns.finish.bind(f.s.store.modelTurns);
    t.mock.method(f.s.store.modelTurns, 'finish', async (...args: Parameters<typeof finish>) => {
      const refusal = await finish(...args);
      if (refusal) {
        stop = mode === 'shutdown' ? f.s.kernel.close() : f.s.kernel.cancel(f.principal, f.id);
        void stop.catch(() => {});
      }
      return refusal;
    });
    const status = mode === 'shutdown' ? 'failed' : 'cancelled';
    await f.supply(1);
    await f.wait(status);
    assert.ok(stop);
    await stop;
    checkRefused(f, 'context_limit', status);
  });

test('shutdown before a refusal can commit recovers as interrupted, with no proposed tools to replay', async (t) => {
  const f = await parked(t);
  let stop: Promise<void> | undefined;
  const terminal = f.s.store.checkpointTerminal.bind(f.s.store);
  t.mock.method(f.s.store, 'checkpointTerminal', (...args: Parameters<typeof terminal>) => {
    if (args[0].id === f.id && args[0].error?.code === 'context_limit') {
      stop ??= f.s.kernel.close();
      throw Object.assign(Error('fixture: terminal writer unavailable'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 5,
      });
    }
    return terminal(...args);
  });
  await f.supply(1);
  await waitFor(() => !!stop, 30_000);
  await stop;
  const { gateway, driver } = await f.reopen();
  const recovered = gateway.store.run(f.id);
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.checkpoint.turn, 1);
  assert.equal(recovered.checkpoint.pending?.length ?? 0, 0);
  assert.equal(recovered.usage?.total_tokens, 15);
  assert.equal(recovered.metadata['oaa.usage_complete'], 'false');
  assert.equal(driver.calls, 0);
  assert.equal(gateway.store.steps(f.id).length, 2);
  assert.equal(f.toolDispatches, 0);
});

test('plan admission refunds only a dynamic prompt, counts every escaped call ID and allows an exact fit', () => {
  const base = 'mandatory\n',
    sent = base + 'files: \u6c34\u{1f680}\n';
  const plan: ToolPlanMessage = {
    role: 'assistant',
    content: '\ud800',
    tool_calls: [
      { id: 'one"', name: 'a', arguments: {} },
      { id: '\u4e8c\n', name: 'b', arguments: { value: '\u{1f680}' } },
    ],
    providerItems: [{ note: 'opaque' }],
  };
  const replies = plan.tool_calls.map((c) => ({ role: 'tool', tool_call_id: c.id, content: '' }));
  const size = Buffer.byteLength(
    JSON.stringify([
      { role: 'system', content: base },
      { role: 'user', content: '' },
      plan,
      ...replies,
    ]),
  );
  const admitted = (over: number) =>
    modelContextWitness([
      { role: 'system', content: sent },
      { role: 'user', content: 'x'.repeat(LIMITS.contextBytes - size + over) },
    ]);
  assert.deepEqual(prepareToolPlan(admitted(0), sent, base, plan), plan);
  assert.throws(() => prepareToolPlan(admitted(1), sent, base, plan), {
    code: 'context_limit',
    status: 409,
  });
  assert.throws(() => prepareToolPlan(admitted(0), sent, sent, plan), {
    code: 'context_limit',
    status: 409,
  });
});

test('new provider state pins the actual prompt, even before it has a stored checkpoint', () => {
  const base = 'core',
    system = base + ' optional instructions'.repeat(32);
  const projection = { text: 'ready', calls: [{ id: 'one', name: 'inspect', arguments: {} }] };
  const providerState = {
    format: 'oaa.provider-turn.v1' as const,
    protocol: 'openai-responses' as const,
    target: 'a'.repeat(64),
    prefix: 'b'.repeat(64),
    items: [],
    projection: sha(JSON.stringify(projection)),
  };
  const answer: ModelResult = {
    ...projection,
    providerState,
    providerItems: [{ ignored: true }],
    finish: 'tool_calls',
    usage: null,
  };
  const message = {
    role: 'assistant',
    content: projection.text,
    tool_calls: projection.calls,
    providerState,
  };
  const reply = { role: 'tool', tool_call_id: 'one', content: '' };
  const prefix = [
    { role: 'system' as const, content: system },
    { role: 'user' as const, content: '' },
  ];
  const accepted = captureModelAnswer(
    answer,
    modelContextWitness(prefix),
    system,
    () => base,
  ).decision;
  assert.equal(accepted.kind, 'accepted');
  assert.deepEqual(accepted.message, message);
  const length = Buffer.byteLength(JSON.stringify([...prefix, message, reply]));
  prefix[1]!.content = 'x'.repeat(LIMITS.contextBytes - length + 1);
  const admitted = modelContextWitness(prefix);
  assert.deepEqual(
    prepareToolPlan(admitted, system, base, { ...message, role: 'assistant' }),
    message,
  );
  const refused = captureModelAnswer(answer, admitted, system, () => base).decision;
  assert.equal(refused.kind, 'refused');
  assert.equal(refused.fault.code, 'context_limit');
});

test('the private bridge offer is part of the admitted plan and a stopped answer cannot gain calls later', () => {
  const stamp = { mode: 'caller' as const, grant: 'c'.repeat(64) };
  const system = 'fixture',
    calls = [{ id: 'one', name: 'inspect', arguments: {} }],
    text = 'ready';
  const providerState = {
    format: 'oaa.provider-turn.v1' as const,
    protocol: 'anthropic-messages' as const,
    target: 'a'.repeat(64),
    prefix: 'b'.repeat(64),
    projection: sha(JSON.stringify({ text, calls })),
    items: [{ type: 'tool_use', id: 'one', name: 'inspect', input: {} }],
  };
  const answer: ModelResult = { text, calls, providerState, finish: 'tool_calls', usage: null };
  const prefix = [
    { role: 'system' as const, content: system },
    { role: 'user' as const, content: '' },
  ];
  const bytes = Buffer.byteLength(
    JSON.stringify([
      ...prefix,
      {
        role: 'assistant',
        content: text,
        tool_calls: calls,
        providerState,
        bridgeToolOffer: stamp,
      },
      { role: 'tool', tool_call_id: 'one', content: '' },
    ]),
  );
  prefix[1]!.content = 'x'.repeat(LIMITS.contextBytes - bytes);
  const take = () =>
    captureModelAnswer(answer, modelContextWitness(prefix), system, () => system, stamp).decision;
  assert.equal(take().kind, 'accepted');
  prefix[1]!.content += 'x';
  const refused = take();
  assert.equal(refused.kind, 'refused');
  assert.equal(refused.fault.code, 'context_limit');
  providerState.items[0]!.id = 'another';
  assert.throws(take, { code: 'invalid_provider_state' });
  const stopped: ModelResult = { text: 'done', calls: [], usage: null, finish: 'stop' };
  const captured = captureModelAnswer(stopped, modelContextWitness([]), '', () => '', stamp);
  stopped.calls.push(calls[0]!);
  assert.equal(captured.calls, 0);
  assert.equal(captured.decision.kind, 'accepted');
  assert.deepEqual(captured.decision.message.tool_calls, []);
});

test('an accepted plan detaches worker-owned arguments without evaluating their getters twice', () => {
  let reads = 0;
  const args = {
    get sequence() {
      return ++reads;
    },
  };
  const plan: ToolPlanMessage = {
    role: 'assistant',
    content: 'ok',
    tool_calls: [{ id: 'one', name: 'inspect', arguments: args }],
  };
  const witness = modelContextWitness([{ role: 'system', content: 'fixture' }]);
  const stable = prepareToolPlan(witness, 'fixture', 'fixture', plan);
  plan.tool_calls[0]!.name = 'after';
  assert.deepEqual(stable.tool_calls, [{ id: 'one', name: 'inspect', arguments: { sequence: 1 } }]);
  assert.equal(reads, 1);
  const rewritten = Object.assign(plan.tool_calls[0]!, {
    toJSON() {
      return { id: 'wrong', name: 'different', arguments: {} };
    },
  });
  assert.throws(
    () => prepareToolPlan(witness, 'fixture', 'fixture', { ...plan, tool_calls: [rewritten] }),
    { code: 'invalid_tool_calls' },
  );
});

test('the decoded size is checked when native raw JSON numbers expand on checkpoint round trip', () => {
  const raw = (JSON as JSON & { rawJSON: (text: string) => unknown }).rawJSON;
  const plan: ToolPlanMessage = {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'one', name: 'inspect', arguments: { n: raw('1e20') } }],
  };
  const prefix = [
    { role: 'system' as const, content: '' },
    { role: 'user' as const, content: '' },
  ];
  const minimum = Buffer.byteLength(
    JSON.stringify([...prefix, plan, { role: 'tool', tool_call_id: 'one', content: '' }]),
  );
  prefix[1]!.content = 'x'.repeat(LIMITS.contextBytes - minimum);
  assert.throws(() => prepareToolPlan(modelContextWitness(prefix), '', '', plan), {
    code: 'context_limit',
  });
});
