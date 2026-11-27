import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import type OpenAI from 'openai';
import { providerSchema, workerSchema } from '../src/config/config.js';
import { advertisedExecution, connectWorker } from '../src/fabric/network.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';
import { OpenAIModel } from '../src/providers/models.js';
import { checkResponsesToolProjection } from '../src/providers/responses-bridge.js';
import { agent, FixtureModel, setup, token, waitFor } from './helpers.js';

type Item = Record<string, unknown>;
type Tool = {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict: false;
};
type Wire = {
  tools: Tool[];
  input: Item[];
  tool_choice?: unknown;
  store: boolean;
  previous_response_id?: string;
};
const reason = {
  type: 'reasoning',
  id: 'rs_fixture',
  summary: [],
  encrypted_content: 'opaque fixture bytes',
};
const fn = (id: string, name = 'inspect', args = '{}') => ({
  type: 'function_call',
  id: 'fc_' + id,
  call_id: id,
  name,
  arguments: args,
  status: 'completed',
});
const done = {
  type: 'message',
  role: 'assistant',
  id: 'msg_done',
  content: [{ type: 'output_text', text: 'done' }],
};
const tool = (name: string) => ({
  type: 'function',
  name,
  parameters: { type: 'object', properties: {} },
});
const result = (call_id: string, output = 'confirmed') => ({
  type: 'function_call_output',
  call_id,
  output,
});
const allowed = (mode: 'auto' | 'required', ...names: string[]) =>
  ({
    type: 'allowed_tools',
    mode,
    tools: names.map((name) => ({ type: 'function', name })),
  }) satisfies OpenAI.Responses.ToolChoiceAllowed;
const url = '/v1/compat/responses';
const headers = { authorization: 'Bearer ' + token, 'x-oaa-client-tools': 'bridge' };

async function lab(
  t: TestContext,
  turns: Item[][],
  options: {
    host?: boolean;
    multiple?: boolean;
    clientOnly?: boolean;
    largeSchema?: boolean;
    rejectChange?: boolean;
    v1Only?: boolean;
    remote?: boolean;
  } = {},
) {
  const config = providerSchema.parse({
    kind: 'openai-responses',
    baseUrl: 'https://fixture.invalid/v1',
    apiKeyEnv: 'UNUSED',
  });
  const requests: Wire[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init: RequestInit) => {
    assert.equal(String(input), 'https://fixture.invalid/v1/responses');
    const body = JSON.parse(String(init.body)) as Wire;
    requests.push(body);
    if (options.rejectChange && body.input.some((i) => i.type === 'additional_tools'))
      return Response.json(
        { error: { message: 'Input item not supported by fixture.' } },
        { status: 400 },
      );
    const output = turns[requests.length - 1];
    assert.ok(output, 'unexpected provider request');
    const event = {
      type: 'response.completed',
      response: {
        status: 'completed',
        output,
        usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
      },
    };
    return new Response('data: ' + JSON.stringify(event) + '\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const driver = new OpenAIModel(config, 'fixture');
  const local = Object.assign(new FixtureModel(), {
    providerStateVersion: 1 as const,
    bridgeReplayVersion: 1 as const,
    ...(!options.v1Only ? { bridgeReplayProtocol: 'openai-responses' as const } : {}),
  });
  t.mock.method(local, 'call', driver.call.bind(driver));
  const peer = 'responses-peer',
    env = 'OAA_RESPONSES_FIXTURE_NODE_KEY',
    key = 'disposable-responses-fixture';
  if (options.remote) {
    const old = process.env[env];
    process.env[env] = key;
    t.after(() => {
      if (old === undefined) delete process.env[env];
      else process.env[env] = old;
    });
  }
  const s = await setup(local, {
    approvalTimeoutMs: 300_000,
    ...(options.remote
      ? { nodeKeys: [{ nodeId: peer, owner: 'owner', agents: ['agent/test'], tokenEnv: env }] }
      : {}),
  });
  let reopened: Awaited<ReturnType<typeof createGateway>> | undefined;
  const stop = new AbortController();
  let worker: Promise<void> | undefined,
    remoteReplays = 0;
  t.after(async () => {
    stop.abort();
    await worker;
    await reopened?.app.close();
    await s.cleanup();
  });
  if (options.remote) {
    const file = path.join(s.dir, 'peer.token');
    await writeFile(file, key, { mode: 0o600 });
    const wc = workerSchema.parse({
      nodeId: peer,
      dataDir: path.join(s.dir, 'peer'),
      gatewayUrl: await s.listen(),
      tokenFile: file,
    });
    const runtime = new WorkerRuntime(wc, new Map(), new Map([['fixture', driver]]));
    const execute = runtime.execute.bind(runtime);
    t.mock.method(runtime, 'execute', (...args: Parameters<typeof execute>) => {
      const w = args[0];
      if (w.kind === 'model' && w.bridgeReplay) {
        assert.equal(w.bridgeReplay.protocol, 'openai-responses');
        remoteReplays++;
      }
      return execute(...args);
    });
    const legacy = advertisedExecution(runtime.advertisement().execution, {
      byok: false,
      sandbox: false,
      providerState: true,
      bridgeReplay: true,
    });
    assert.equal(legacy?.bridgeReplayProtocols, undefined);
    assert.ok(!legacy?.bridgeReplayProviders?.includes('fixture'));
    worker = connectWorker(wc, stop.signal, runtime);
    void worker.catch(() => {});
    await waitFor(
      () =>
        s.hub
          .inventory('owner')
          .some(
            (n) =>
              n.nodeId === peer &&
              (n.execution as { bridgeReplayProtocols?: Record<string, string> } | undefined)
                ?.bridgeReplayProtocols?.fixture === 'openai-responses',
          ),
      15000,
    );
  }
  const host = builtin('list_files');
  if (options.largeSchema)
    host.capability.inputSchema = {
      ...host.capability.inputSchema,
      examples: ['x'.repeat(2_000_000)],
    };
  const a = agent({
    allowGraph: false,
    tools: options.host ? [host] : [],
    ...(options.clientOnly
      ? { access: { modes: ['client'], defaultMode: 'client', approval: 'auto', trust: 'private' } }
      : {}),
  });
  s.store.publish('owner', makeBundle(a));
  const current = () => reopened ?? s;
  const send = (b: Record<string, unknown>) =>
    current().app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...(options.clientOnly ? { 'x-oaa-tool-boundary': 'client' } : {}) },
      payload: {
        model: a.id,
        tools: options.multiple ? [tool('inspect'), tool('verify')] : [tool('inspect')],
        ...b,
      },
    });
  const park = async (choice?: string) => {
    const r = await send({ input: 'offline fixture', ...(choice ? { tool_choice: choice } : {}) });
    assert.equal(r.statusCode, 200, r.body);
    const id = String(r.headers['x-run-id']);
    assert.equal(current().store.run(id).status, 'requires_action');
    const call = r.json().output.find((x: { type: string }) => x.type === 'function_call');
    assert.ok(call);
    return { id, callId: String(call.call_id) };
  };
  const submit = (p: { id: string; callId: string }, none = false) =>
    send({
      previous_response_id: p.id,
      input: [result(p.callId)],
      ...(none ? { tool_choice: 'none' } : {}),
    });
  const reopen = async (overrides: Partial<typeof config> = {}) => {
    await current().app.close();
    reopened = await createGateway(
      s.config,
      new WorkerRuntime(
        s.runtime.config,
        new Map(),
        new Map([['fixture', new OpenAIModel({ ...config, ...overrides }, 'fixture')]]),
      ),
    );
    await reopened.app.ready();
    reopened.kernel.start();
    return reopened;
  };
  return { s, current, requests, send, park, submit, reopen, remoteReplays: () => remoteReplays };
}

test('Responses keeps the encrypted reasoning, both IDs and original declarations when disabling caller tools', async (t) => {
  const first = [reason, fn('outer')];
  const f = await lab(t, [first, [done]]);
  const p = await f.park();
  const g = await f.reopen();
  await f.submit(p, true);
  const run = g.store.run(p.id);
  assert.equal(run.status, 'completed', run.error?.code);
  assert.deepEqual(f.requests[1]!.input, [...f.requests[0]!.input, ...first, result('outer')]);
  assert.deepEqual(f.requests[1]!.tools, f.requests[0]!.tools);
  assert.equal(f.requests[1]!.tool_choice, 'none');
  assert.ok(f.requests.every((r) => r.store === false && r.previous_response_id === undefined));
  assert.deepEqual(
    g.store.steps(p.id).map((s) => [s.name, s.result?.value]),
    [['inspect', 'confirmed']],
  );
  await f.submit(p, true);
  assert.equal(f.requests.length, 2);
});

test('Responses adds a published function after the confirmed return and reconstructs it once after restart', async (t) => {
  const first = [reason, fn('outer', 'verify')];
  const f = await lab(t, [first, [fn('inner', 'list_files')], [done], [done]], {
    host: true,
    multiple: true,
  });
  const p = await f.park('required');
  const g = await f.reopen();
  await f.submit(p);
  const run = g.store.run(p.id);
  assert.equal(run.status, 'completed', run.error?.code);
  assert.deepEqual(
    g.store.steps(p.id).map((s) => [s.name, s.status]),
    [
      ['verify', 'completed'],
      ['list_files', 'completed'],
    ],
  );
  assert.deepEqual(
    f.requests[0]!.tools.map((t) => t.name),
    ['inspect', 'verify'],
  );
  const host = builtin('list_files');
  const addition = {
    role: 'developer',
    type: 'additional_tools',
    tools: [
      {
        type: 'function',
        name: host.name,
        description: host.capability.description,
        parameters: host.capability.inputSchema,
        strict: false,
      },
    ],
  };
  const history = [...f.requests[0]!.input, ...first, result('outer'), addition];
  assert.deepEqual(f.requests[1]!.input, history);
  const later = await f.reopen();
  const follow = await f.send({ previous_response_id: p.id, input: 'continue' });
  assert.equal(later.store.run(String(follow.headers['x-run-id'])).status, 'completed');
  assert.equal(f.requests.length, 4);
  for (const r of f.requests.slice(1)) {
    assert.deepEqual(r.tools, f.requests[0]!.tools);
    assert.deepEqual(r.input.slice(0, history.length), history);
    assert.deepEqual(
      r.input.filter((i) => i.type === 'additional_tools'),
      [addition],
    );
  }
});

test('a hybrid Responses continuation narrows allowed_tools without losing local execution', async (t) => {
  const f = await lab(t, [[reason, fn('outer')], [fn('inner', 'list_files')], [done]], {
    host: true,
  });
  const p = await f.park();
  await f.submit(p, true);
  const run = f.s.store.run(p.id);
  assert.equal(run.status, 'completed', run.error?.code);
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => s.name),
    ['inspect', 'list_files'],
  );
  for (const r of f.requests.slice(1)) {
    assert.deepEqual(r.tools, f.requests[0]!.tools);
    assert.deepEqual(r.tool_choice, allowed('auto', 'list_files'));
    assert.ok(!r.input.some((i) => i.type === 'additional_tools'));
  }
});

test('a disabled Responses call rejects its entire new batch before either sibling is handed out', async (t) => {
  const f = await lab(
    t,
    [
      [reason, fn('outer')],
      [fn('inner', 'list_files'), fn('again')],
    ],
    { host: true },
  );
  const p = await f.park();
  await f.submit(p, true);
  const run = f.s.store.run(p.id);
  assert.equal(run.error?.code, 'tool_denied');
  assert.equal(f.requests.length, 2);
  assert.equal(f.s.store.approvals(p.id).length, 1);
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => [s.name, s.result?.value]),
    [['inspect', 'confirmed']],
  );
});

for (const [label, choice, expected] of [
  ['required', 'required', allowed('required', 'inspect', 'verify')],
  ['named', { type: 'function', name: 'inspect' }, { type: 'function', name: 'inspect' }],
] as const) {
  test(`a ${label} choice on the next run restricts the original Responses catalog`, async (t) => {
    const f = await lab(t, [[fn('one')], [done], [fn('two', 'inspect')]], {
      host: true,
      multiple: true,
    });
    const p = await f.park();
    await f.submit(p);
    const r = await f.send({ previous_response_id: p.id, input: 'review', tool_choice: choice });
    assert.equal(r.statusCode, 200, r.body);
    const run = f.s.store.run(String(r.headers['x-run-id']));
    assert.equal(run.status, 'requires_action', run.error?.code);
    const wire = f.requests.at(-1)!;
    assert.deepEqual(wire.tools, f.requests[0]!.tools);
    assert.deepEqual(wire.tool_choice, expected);
    assert.ok(!wire.input.some((i) => i.type === 'additional_tools'));
  });
}

test('a client-only continuation neither reveals nor enables a published helper', async (t) => {
  const f = await lab(t, [[fn('caller')], [fn('local', 'list_files')]], {
    host: true,
    clientOnly: true,
  });
  const p = await f.park('required');
  await f.submit(p, true);
  assert.equal(f.s.store.run(p.id).error?.code, 'tool_denied');
  for (const r of f.requests) {
    assert.deepEqual(
      r.tools.map((t) => t.name),
      ['inspect'],
    );
    assert.ok(!r.input.some((i) => i.type === 'additional_tools'));
  }
  assert.equal(f.requests[1]?.tool_choice, 'none');
  assert.equal(f.s.store.steps(p.id).length, 1);
});

test('a native declaration echo is data, not a grant, and retains its position across disable', async (t) => {
  const original = { ...tool('inspect'), description: 'Caller tool inspect', strict: false };
  const echo = { type: 'additional_tools', role: 'developer', id: 'at_echo', tools: [original] };
  const first = [reason, echo, fn('caller')];
  const f = await lab(t, [first, [done]]);
  const p = await f.park();
  await f.submit(p, true);
  assert.equal(f.s.store.run(p.id).status, 'completed', f.s.store.run(p.id).error?.code);
  assert.deepEqual(f.requests[1]?.input, [...f.requests[0]!.input, ...first, result('caller')]);
  assert.equal(f.requests[1]?.tool_choice, 'none');
});

for (const [label, control] of [
  [
    'unverified declaration',
    {
      type: 'additional_tools',
      role: 'developer',
      tools: [{ ...tool('inspect'), strict: false, description: 'different contract' }],
    },
  ],
  [
    'unverified search result',
    { type: 'tool_search_output', tools: [{ ...tool('not_published'), strict: false }] },
  ],
  ['configuration update', { type: 'configuration_update' }],
  ['wrong message author', { type: 'message', role: 'user', content: 'fixture' }],
  ['unconfirmed tool return', result('unconfirmed')],
] as const) {
  test(`a Responses ${label} is rejected before handing out the first caller action`, async (t) => {
    const f = await lab(t, [[reason, control, fn('caller')]]);
    const r = await f.send({ input: 'fixture' });
    const id = String(r.headers['x-run-id']);
    assert.equal(f.s.store.run(id).error?.code, 'invalid_provider_state');
    assert.equal(f.s.store.run(id).usage?.total_tokens, 6);
    assert.deepEqual(f.s.store.steps(id), []);
    assert.deepEqual(f.s.store.approvals(id), []);
  });
}

test('a completed bridged function must have the exact normalized call ID, name, arguments and execution context', () => {
  const call = { id: 'call_a', name: 'inspect', arguments: { x: 1 } },
    item = fn(call.id, call.name, '{"x":1}');
  checkResponsesToolProjection([reason, { ...item, caller: { type: 'direct' } }], [call]);
  for (const changed of [
    { ...item, call_id: item.id },
    { ...item, name: 'other' },
    { ...item, arguments: '{"x":2}' },
    { ...item, status: 'incomplete' },
    { ...item, namespace: 'other' },
    { ...item, caller: { type: 'program', caller_id: 'p' } },
  ])
    assert.throws(() => checkResponsesToolProjection([changed], [call]), {
      code: 'invalid_provider_state',
    });
});

test('an older worker with an unqualified bridge flag cannot replay Responses; upgrade resumes the same run', async (t) => {
  const f = await lab(t, [[fn('caller')], [done]], { v1Only: true });
  const p = await f.park();
  await f.submit(p, true);
  assert.equal(f.s.store.run(p.id).status, 'interrupted');
  assert.equal(f.s.store.run(p.id).error?.code, 'provider_state_unsupported');
  assert.equal(f.requests.length, 1);
  assert.equal(f.s.store.steps(p.id)[0]?.result?.value, 'confirmed');
  const g = await f.reopen();
  const r = await g.app.inject({
    method: 'POST',
    url: '/v1/runs/' + p.id + '/resume',
    headers,
    payload: {},
  });
  assert.ok(r.statusCode < 300, r.body);
  await waitFor(() => g.store.run(p.id).status === 'completed', 15000);
  assert.equal(f.requests.length, 2);
  assert.equal(g.store.approvals(p.id).length, 1);
});

test('qualified Responses replay is routed to the matching WebSocket worker rather than a v1 worker with the same alias', async (t) => {
  const f = await lab(t, [[fn('caller')], [done]], { v1Only: true, remote: true });
  const p = await f.park();
  await f.submit(p, true);
  assert.equal(f.s.store.run(p.id).status, 'completed', f.s.store.run(p.id).error?.code);
  assert.equal(f.remoteReplays(), 1);
  assert.equal(f.requests[1]?.tool_choice, 'none');
});

test('a different provider on restart cannot reuse the same Responses prefix or repeat its caller result', async (t) => {
  const f = await lab(t, [[reason, fn('caller')]]);
  const p = await f.park();
  const g = await f.reopen({ baseUrl: 'https://different.invalid' });
  await f.submit(p, true);
  assert.equal(g.store.run(p.id).error?.code, 'provider_state_mismatch');
  assert.equal(f.requests.length, 1);
  assert.equal(g.store.steps(p.id)[0]?.result?.value, 'confirmed');
});

test('an unsupported developer addition keeps its confirmed caller result and is never retried with stripped history', async (t) => {
  const f = await lab(t, [[reason, fn('caller')]], { host: true, rejectChange: true });
  const p = await f.park('required');
  await f.submit(p);
  assert.equal(f.s.store.run(p.id).error?.code, 'upstream_failed');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests[1]?.input.slice(-4, -1), [reason, fn('caller'), result('caller')]);
  assert.equal(f.s.store.steps(p.id)[0]?.result?.value, 'confirmed');
});

test('an oversized Responses addition is refused before dispatch, without repeating the caller action', async (t) => {
  const f = await lab(t, [[reason, fn('caller')]], { host: true, largeSchema: true });
  const p = await f.park('required');
  await f.submit(p);
  assert.equal(f.s.store.run(p.id).error?.code, 'context_limit');
  assert.equal(f.requests.length, 1);
  assert.equal(f.s.store.steps(p.id)[0]?.result?.value, 'confirmed');
});
