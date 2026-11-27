import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { providerSchema, workerSchema } from '../src/config/config.js';
import type { Work } from '../src/core/contracts.js';
import { advertisedExecution, connectWorker } from '../src/fabric/network.js';
import { modelWorkControls } from '../src/fabric/model-bridge-controls.js';
import { withClientBindings } from '../src/kernel/client-tools.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { makeBundle, builtin } from '../src/lang/bundle.js';
import { AnthropicModel } from '../src/providers/models.js';
import { captureProviderState } from '../src/providers/provider-state.js';
import { agent, FixtureModel, setup, token, waitFor } from './helpers.js';

type Block = Record<string, unknown>;
type Request = {
  tools?: { name: string; description: string; input_schema: unknown }[];
  tool_choice?: { type: string; name?: string };
  system?: string;
  messages: { role: string; content: Block[] }[];
};
const done = { type: 'text', text: 'done' };
const thinking = { type: 'thinking', thinking: '', signature: 'fixture-signed' };
const use = (id: string, name = 'inspect') => ({ type: 'tool_use', id, name, input: {} });
const caller = {
  type: 'function',
  name: 'inspect',
  parameters: { type: 'object', properties: {} },
};
const headers = { 'x-oaa-client-tools': 'bridge' };
const url = '/v1/compat/responses';

function stream(blocks: Block[]) {
  const events: Block[] = [
    { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } },
  ];
  for (const [index, content_block] of blocks.entries()) {
    events.push(
      { type: 'content_block_start', index, content_block },
      { type: 'content_block_stop', index },
    );
  }
  events.push(
    {
      type: 'message_delta',
      delta: { stop_reason: blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: 2 },
    },
    { type: 'message_stop' },
  );
  return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function lab(
  t: TestContext,
  turns: Block[][],
  options: {
    host?: boolean;
    inline?: boolean;
    clientOnly?: boolean;
    multiple?: boolean;
    legacyWorker?: boolean;
    remote?: boolean;
    largeSchema?: boolean;
    rejectInline?: boolean;
    changedInput?: boolean;
  } = {},
) {
  const config = providerSchema.parse({
    kind: 'anthropic-messages',
    baseUrl: 'https://fixture.invalid',
    apiKeyEnv: 'UNUSED',
    ...(options.inline ? { anthropicInlineToolChanges: true } : {}),
  });
  const requests: Request[] = [],
    betas: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init: RequestInit) => {
    assert.equal(new URL(String(input)).hostname, 'fixture.invalid');
    requests.push(JSON.parse(String(init.body)));
    betas.push(new Headers(init.headers).get('anthropic-beta'));
    if (options.rejectInline && betas.at(-1))
      return Response.json(
        {
          error: { type: 'invalid_request_error', message: 'Beta not supported by this fixture.' },
        },
        { status: 400 },
      );
    const blocks = turns[requests.length - 1];
    assert.ok(blocks, 'unexpected provider request');
    return stream(blocks);
  });
  const driver = new AnthropicModel(config, 'fixture');
  const local = Object.assign(new FixtureModel(), {
    providerStateVersion: 1 as const,
    ...(options.legacyWorker ? {} : { bridgeReplayVersion: 1 as const }),
  });
  t.mock.method(local, 'call', (...args: Parameters<typeof driver.call>) => {
    if (options.changedInput && requests.length)
      args[1] = args[1].map((m) =>
        m.role === 'user' ? { ...m, content: m.content + ' changed' } : m,
      );
    return driver.call(...args);
  });
  const peer = 'replay-peer',
    env = 'OAA_BRIDGE_REPLAY_FIXTURE',
    key = 'disposable-bridge-replay-fixture';
  if (options.remote) {
    const previous = process.env[env];
    process.env[env] = key;
    t.after(() => {
      if (previous === undefined) delete process.env[env];
      else process.env[env] = previous;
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
    const file = path.join(s.dir, 'replay-peer.token');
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
      const work = args[0];
      if (work.kind === 'model' && work.bridgeReplay) {
        remoteReplays++;
        assert.ok(work.messages.some((m) => m.bridgeToolOffer?.grant === work.bridgeReplay!.grant));
      }
      return execute(...args);
    });
    const full = runtime.advertisement().execution;
    assert.equal(
      advertisedExecution(full, { byok: false, sandbox: false, providerState: true })
        ?.bridgeReplayProviders,
      undefined,
    );
    worker = connectWorker(wc, stop.signal, runtime);
    void worker.catch(() => {});
    await waitFor(
      () =>
        s.hub
          .inventory('owner')
          .some(
            (n) =>
              n.nodeId === peer &&
              (
                n.execution as { bridgeReplayProviders?: string[] } | undefined
              )?.bridgeReplayProviders?.includes('fixture'),
          ),
      15_000,
    );
  }
  const localTool = builtin('list_files');
  if (options.largeSchema)
    localTool.capability.inputSchema = {
      ...localTool.capability.inputSchema,
      examples: ['x'.repeat(2_000_000)],
    };
  const a = agent({
    tools: options.host ? [localTool] : [],
    allowGraph: false,
    ...(options.clientOnly
      ? { access: { modes: ['client'], defaultMode: 'client', approval: 'auto', trust: 'private' } }
      : {}),
  });
  s.store.publish('owner', makeBundle(a));
  const tools = options.multiple ? [caller, { ...caller, name: 'verify' }] : [caller];
  const send = (b: Record<string, unknown>) =>
    (reopened ?? s).app.inject({
      method: 'POST',
      url,
      payload: { model: a.id, tools, ...b },
      headers: {
        authorization: 'Bearer ' + token,
        ...headers,
        ...(options.clientOnly ? { 'x-oaa-tool-boundary': 'client' } : {}),
      },
    });
  const reopen = async (overrides: Partial<typeof config> = {}) => {
    await (reopened ?? s).app.close();
    reopened = await createGateway(
      s.config,
      new WorkerRuntime(
        s.runtime.config,
        new Map(),
        new Map([['fixture', new AnthropicModel({ ...config, ...overrides }, 'fixture')]]),
      ),
    );
    await reopened.app.ready();
    reopened.kernel.start();
    return reopened;
  };
  const park = async (choice?: string) => {
    const reply = await send({
      input: 'offline fixture',
      ...(choice ? { tool_choice: choice } : {}),
    });
    assert.equal(reply.statusCode, 200, reply.body);
    const id = String(reply.headers['x-run-id']);
    assert.equal((reopened ?? s).store.run(id).status, 'requires_action');
    const call = reply.json().output.find((o: { type: string }) => o.type === 'function_call');
    assert.ok(call);
    return { id, callId: String(call.call_id) };
  };
  const submit = (p: { id: string; callId: string }, none = false) =>
    send({
      previous_response_id: p.id,
      input: [{ type: 'function_call_output', call_id: p.callId, output: 'confirmed' }],
      ...(none ? { tool_choice: 'none' } : {}),
    });
  return { s, requests, betas, send, park, submit, reopen, remoteReplays: () => remoteReplays };
}

test('turning off a bridged caller preserves the signed declarations and sends a native none choice', async (t) => {
  const blocks = [thinking, use('one')];
  const f = await lab(t, [blocks, [done]]);
  const p = await f.park();
  await f.submit(p, true);
  const run = f.s.store.run(p.id);
  assert.equal(run.status, 'completed', run.error?.code);
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => [s.name, s.result?.value]),
    [['inspect', 'confirmed']],
  );
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests[1]!.tools, f.requests[0]!.tools);
  assert.deepEqual(f.requests[1]!.tool_choice, { type: 'none' });
  assert.deepEqual(f.requests[1]!.messages.find((m) => m.role === 'assistant')?.content, blocks);
  assert.deepEqual(f.requests[1]!.messages.at(-1)?.content, [
    { type: 'tool_result', tool_use_id: 'one', content: 'confirmed' },
  ]);
  assert.deepEqual(f.betas, [null, null]);
});

test('a forced caller result can restore and actually use a published local tool on the same run', async (t) => {
  const f = await lab(t, [[use('outer')], [use('inner', 'list_files')], [done]], { host: true });
  const p = await f.park('required');
  await f.submit(p);
  const run = f.s.store.run(p.id);
  assert.equal(run.status, 'completed', run.error?.code);
  assert.deepEqual(
    f.requests.map((r) => r.tools?.map((t) => t.name)),
    [['inspect'], ['list_files', 'inspect'], ['list_files', 'inspect']],
  );
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => [s.name, s.status]),
    [
      ['inspect', 'completed'],
      ['list_files', 'completed'],
    ],
  );
  assert.equal(f.requests[2]!.messages.at(-1)?.content[0]?.tool_use_id, 'inner');
  assert.deepEqual(f.betas, [null, null, null]);
});

test('a disabled caller in a fresh mixed plan cannot open another action or start its sibling', async (t) => {
  const f = await lab(t, [[use('outer')], [use('local', 'list_files'), use('again')]], {
    host: true,
  });
  const p = await f.park();
  await f.submit(p, true);
  const run = f.s.store.run(p.id);
  assert.equal(run.error?.code, 'tool_denied');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(
    f.requests[1]!.tools?.map((t) => t.name),
    ['list_files'],
  );
  assert.equal(f.s.store.approvals(p.id).length, 1);
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => [s.name, s.result?.value]),
    [['inspect', 'confirmed']],
  );
  assert.equal(run.checkpoint.pending?.length ?? 0, 0);
});

test('signed tool additions survive SQLite restart and are replayed once before each subsequent assistant turn', async (t) => {
  const first = [thinking, use('outer')];
  const f = await lab(t, [first, [use('inner', 'list_files')], [done], [done]], {
    host: true,
    inline: true,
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
      ['inspect', 'completed'],
      ['list_files', 'completed'],
    ],
  );
  const later = await f.reopen();
  const follow = await f.send({ previous_response_id: p.id, input: 'continue' });
  assert.equal(later.store.run(String(follow.headers['x-run-id'])).status, 'completed');
  assert.equal(f.requests.length, 4);
  const update = f.requests[1]!.messages.at(-1)!;
  assert.equal(update.role, 'system');
  assert.deepEqual(
    update.content.map((b) => b.type),
    ['tool_addition'],
  );
  const addition = update.content[0]!.tool as {
    type: string;
    definition: { name: string; input_schema: unknown };
  };
  assert.equal(addition.type, 'tool_definition');
  assert.equal(addition.definition.name, 'list_files');
  assert.deepEqual(addition.definition.input_schema, builtin('list_files').capability.inputSchema);
  for (const req of f.requests.slice(1)) {
    assert.deepEqual(req.tools, f.requests[0]!.tools);
    assert.deepEqual(
      req.messages.filter((m) => m.role === 'system'),
      [update],
    );
    assert.deepEqual(req.messages.find((m) => m.role === 'assistant')?.content, first);
    const pos = req.messages.findIndex((m) => m.role === 'system');
    assert.deepEqual(req.messages[pos - 1]?.content, [
      { type: 'tool_result', tool_use_id: 'outer', content: 'confirmed' },
    ]);
  }
  assert.deepEqual(f.betas, [null, ...Array(3).fill('inline-tools-2026-09-15')]);
});

test('signed hybrid disable withdraws only caller tools and leaves a local tool usable', async (t) => {
  const f = await lab(t, [[thinking, use('outer')], [use('local', 'list_files')], [done]], {
    host: true,
    inline: true,
  });
  const p = await f.park();
  await f.submit(p, true);
  assert.equal(f.s.store.run(p.id).status, 'completed', f.s.store.run(p.id).error?.code);
  assert.deepEqual(f.requests[1]!.tools, f.requests[0]!.tools);
  assert.deepEqual(f.requests[1]!.messages.at(-1), {
    role: 'system',
    content: [{ type: 'tool_removal', tool: { type: 'tool_reference', name: 'inspect' } }],
  });
  assert.deepEqual(
    f.requests[2]!.messages.filter((m) => m.role === 'system'),
    [f.requests[1]!.messages.at(-1)],
  );
  assert.deepEqual(
    f.s.store.steps(p.id).map((x) => x.name),
    ['inspect', 'list_files'],
  );
});

test('an unsupported signed catalog change never rewrites history or retries the accepted tool', async (t) => {
  const f = await lab(t, [[thinking, use('outer')], [use('inner', 'list_files')], [done]], {
    host: true,
  });
  const p = await f.park('required');
  await f.submit(p);
  const run = f.s.store.run(p.id);
  assert.equal(run.status, 'interrupted');
  assert.equal(run.error?.code, 'provider_state_unsupported');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(
    f.s.store.steps(p.id).map((x) => [x.name, x.result?.value]),
    [['inspect', 'confirmed']],
  );
  const g = await f.reopen({ anthropicInlineToolChanges: true });
  const resumed = await g.app.inject({
    method: 'POST',
    url: '/v1/runs/' + p.id + '/resume',
    headers: { authorization: 'Bearer ' + token },
    payload: {},
  });
  assert.ok(resumed.statusCode < 300, resumed.body);
  await waitFor(() => g.store.run(p.id).status === 'completed', 15_000);
  assert.equal(f.requests.length, 3);
  assert.equal(g.store.approvals(p.id).length, 1);
  assert.deepEqual(
    g.store.steps(p.id).map((s) => s.name),
    ['inspect', 'list_files'],
  );
});

test('historical declarations cannot authorize a caller that was disabled after restart', async (t) => {
  const f = await lab(t, [[thinking, use('outer')], [use('again')]], {
    host: true,
    clientOnly: true,
  });
  const p = await f.park();
  const g = await f.reopen();
  await f.submit(p, true);
  assert.equal(g.store.run(p.id).error?.code, 'tool_denied');
  assert.deepEqual(
    f.requests.map((r) => r.tools?.map((t) => t.name)),
    [['inspect'], ['inspect']],
  );
  assert.deepEqual(f.requests[1]!.tool_choice, { type: 'none' });
  assert.equal(g.store.approvals(p.id).length, 1);
  assert.deepEqual(
    g.store.steps(p.id).map((s) => s.name),
    ['inspect'],
  );
});

test('changing the Anthropic target on restart is not an eligible tool policy transition', async (t) => {
  const f = await lab(t, [[thinking, use('outer')]]);
  const p = await f.park();
  const g = await f.reopen({ baseUrl: 'https://other.invalid' });
  await f.submit(p, true);
  assert.equal(g.store.run(p.id).error?.code, 'provider_state_mismatch');
  assert.equal(f.requests.length, 1);
  assert.equal(g.store.steps(p.id)[0]?.result?.value, 'confirmed');
});

test('a valid tool result cannot legitimize a different historical user message', async (t) => {
  const f = await lab(t, [[thinking, use('one')]], { changedInput: true });
  const p = await f.park();
  await f.submit(p, true);
  assert.equal(f.s.store.run(p.id).error?.code, 'provider_state_mismatch');
  assert.equal(f.requests.length, 1);
  assert.equal(f.s.store.steps(p.id)[0]?.result?.value, 'confirmed');
});

test('a worker reconstructs descriptions, not handlers or grants, and rejects an inconsistent live selection', () => {
  const a = agent({ tools: [builtin('list_files')] }),
    bound = withClientBindings(a, ['list_files'], { tools: [caller], delivered: 0 });
  const state = captureProviderState(
    providerSchema.parse({ kind: 'anthropic-messages', baseUrl: 'https://fixture.invalid' }),
    a,
    {},
    [],
    { text: '', calls: [] },
  );
  const w: Extract<Work, { kind: 'model' }> = {
    kind: 'model',
    agent: bound.agent,
    toolNames: ['list_files'],
    messages: [{ role: 'assistant', content: '', providerState: state }],
    context: { runId: 'r', sessionId: 's', owner: 'o', digest: 'd', files: [] },
    bridgeReplay: {
      grant: 'a'.repeat(64),
      mode: 'published',
      publishedNames: ['list_files'],
      legacy: ['all'],
    },
  };
  const base = modelWorkControls(w, bound.agent, 1)!;
  assert.deepEqual(Object.keys(base.bridgeReplay!.caller[0]!).sort(), [
    'description',
    'name',
    'parameters',
  ]);
  assert.equal(
    modelWorkControls({ ...w, bridgeReplay: undefined, controls: base }, bound.agent, 1)
      ?.bridgeReplay,
    undefined,
  );
  for (const invalid of [
    { ...w, toolNames: ['inspect'] },
    { ...w, toolBoundary: 'client' as const },
    { ...w, bridgeReplay: { ...w.bridgeReplay!, publishedNames: ['missing'] } },
  ])
    assert.throws(() => modelWorkControls(invalid, bound.agent, 1), { code: 'manifest_mismatch' });
});

test('an oversized native tool update is refused before sending the continuation', async (t) => {
  const f = await lab(t, [[thinking, use('outer')]], {
    host: true,
    inline: true,
    largeSchema: true,
  });
  const p = await f.park('required');
  await f.submit(p);
  assert.equal(f.s.store.run(p.id).error?.code, 'context_limit');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => [s.name, s.result?.value]),
    [['inspect', 'confirmed']],
  );
});

test('an endpoint rejecting inline tools is not retried with stripped history', async (t) => {
  const f = await lab(t, [[thinking, use('outer')]], {
    host: true,
    inline: true,
    rejectInline: true,
  });
  const p = await f.park('required');
  await f.submit(p);
  assert.equal(f.s.store.run(p.id).error?.code, 'upstream_failed');
  assert.deepEqual(f.betas, [null, 'inline-tools-2026-09-15']);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests[1]!.messages.find((m) => m.role === 'assistant')?.content, [
    thinking,
    use('outer'),
  ]);
  assert.equal(f.s.store.steps(p.id)[0]?.result?.value, 'confirmed');
});

test('a negotiated remote worker receives the replay while an older local driver remains eligible for ordinary turns', async (t) => {
  const f = await lab(t, [[thinking, use('outside', 'verify')], [done]], {
    legacyWorker: true,
    remote: true,
    multiple: true,
  });
  const p = await f.park('required');
  await f.submit(p, true);
  assert.equal(f.s.store.run(p.id).status, 'completed', f.s.store.run(p.id).error?.code);
  assert.equal(f.remoteReplays(), 1);
  assert.deepEqual(f.requests[1]!.tools, f.requests[0]!.tools);
  assert.deepEqual(f.requests[1]!.tool_choice, { type: 'none' });
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => [s.name, s.result?.value]),
    [['verify', 'confirmed']],
  );
});

test('an old-only worker cannot receive a downgraded replay; upgrading resumes the same recorded result', async (t) => {
  const f = await lab(t, [[thinking, use('one')], [done]], { legacyWorker: true });
  const p = await f.park();
  await f.submit(p, true);
  const first = f.s.store.run(p.id);
  assert.equal(first.status, 'interrupted');
  assert.equal(first.error?.code, 'provider_state_unsupported');
  assert.equal(f.requests.length, 1);
  assert.equal(f.s.store.steps(p.id)[0]?.result?.value, 'confirmed');
  const g = await f.reopen();
  const resume = await g.app.inject({
    method: 'POST',
    url: '/v1/runs/' + p.id + '/resume',
    headers: { authorization: 'Bearer ' + token },
    payload: {},
  });
  assert.ok(resume.statusCode < 300, resume.body);
  await waitFor(() => g.store.run(p.id).status === 'completed', 15_000);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(
    g.store.steps(p.id).map((s) => s.name),
    ['inspect'],
  );
  assert.equal(g.store.approvals(p.id).length, 1);
});

test('a new caller declaration cannot stand in for a saved declaration with the same name', async (t) => {
  const f = await lab(t, [[thinking, use('one')], [done]]);
  const p = await f.park();
  await f.submit(p, true);
  const changed = await f.send({
    previous_response_id: p.id,
    input: 'another turn',
    tools: [{ ...caller, description: 'a different tool contract' }],
  });
  const id = String(changed.headers['x-run-id']);
  const next = f.s.store.run(id);
  assert.equal(next.error?.code, 'provider_state_mismatch');
  assert.equal(f.requests.length, 2);
  assert.equal(f.s.store.run(p.id).status, 'completed');
});

test('a first forced caller batch is checked before either a local step or a caller action is opened', async (t) => {
  const f = await lab(t, [[use('caller'), use('local', 'list_files')]], { host: true });
  const result = await f.send({ input: 'fixture', tool_choice: 'required' });
  const id = String(result.headers['x-run-id']);
  assert.equal(f.s.store.run(id).error?.code, 'tool_choice_unmet');
  assert.deepEqual(f.s.store.steps(id), []);
  assert.deepEqual(f.s.store.approvals(id), []);
  assert.equal(f.s.store.run(id).usage?.total_tokens, 6);
});

test('disabling on a partial return still drains the original sibling, without a duplicate turn or action', async (t) => {
  const f = await lab(t, [[thinking, use('a'), use('b', 'verify')], [done]], { multiple: true });
  const p = await f.park();
  const second = f.s.store.approvals(p.id).find((a) => a.id !== p.callId)!;
  assert.ok(second);
  await f.submit(p, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.s.store.run(p.id).status, 'requires_action');
  await f.submit({ id: p.id, callId: second.id });
  assert.equal(f.s.store.run(p.id).status, 'completed', f.s.store.run(p.id).error?.code);
  assert.deepEqual(f.requests[1]!.messages.at(-1)?.content, [
    { type: 'tool_result', tool_use_id: 'a', content: 'confirmed' },
    { type: 'tool_result', tool_use_id: 'b', content: 'confirmed' },
  ]);
  assert.deepEqual(f.requests[1]!.tool_choice, { type: 'none' });
  await f.submit(p, true);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => s.status),
    ['completed', 'completed'],
  );
  assert.equal(f.s.store.approvals(p.id).length, 2);
});
