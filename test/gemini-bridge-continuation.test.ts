import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { providerSchema } from '../src/config/config.js';
import type { Work } from '../src/core/contracts.js';
import { outboundWork } from '../src/fabric/advertised-execution.js';
import { modelWorkControls } from '../src/fabric/model-bridge-controls.js';
import { withClientBindings } from '../src/kernel/client-tools.js';
import { checkGeminiToolProjection } from '../src/providers/gemini-bridge.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';
import { GeminiModel } from '../src/providers/models.js';
import { agent, FixtureModel, setup, token, waitFor } from './helpers.js';

type Part = Record<string, unknown>;
type Wire = {
  tools?: {
    functionDeclarations: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    }[];
  }[];
  contents: { role: string; parts: Part[] }[];
  toolConfig?: { functionCallingConfig: { mode: string; allowedFunctionNames?: string[] } };
  generationConfig: Record<string, unknown>;
};
const fc = (name: string, id?: string): Part => ({
  functionCall: { name, ...(id ? { id } : {}), args: {} },
});
const fr = (name: string, id?: string, output = 'confirmed') => ({
  functionResponse: { name, ...(id ? { id } : {}), response: { result: output } },
});
const signature = 'aXNvbGF0ZWQtc2lnbmF0dXJl',
  signed = (p: Part) => ({ ...p, thoughtSignature: signature });
const done = { text: 'done' },
  caller = (name: string) => ({
    type: 'function',
    name,
    parameters: { type: 'object', properties: {} },
  });
const headers = { authorization: 'Bearer ' + token, 'x-oaa-client-tools': 'bridge' };
const names = (w: Wire) => w.tools?.[0]?.functionDeclarations.map((t) => t.name) ?? [];
function stream(parts: Part[]) {
  const chunk = {
    candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts } }],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
  };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}
async function lab(
  t: TestContext,
  turns: Part[][],
  options: {
    host?: boolean;
    graph?: boolean;
    large?: boolean;
    multiple?: boolean;
    clientOnly?: boolean;
    legacy?: boolean;
    rejectSubset?: boolean;
  } = {},
) {
  const config = providerSchema.parse({
    kind: 'gemini-generate',
    baseUrl: 'https://fixture.invalid/v1beta',
    apiKeyEnv: 'UNUSED',
  });
  const driver = new GeminiModel(config, 'fixture'),
    requests: Wire[] = [];
  t.mock.method(globalThis, 'fetch', async (u: RequestInfo | URL, init: RequestInit) => {
    assert.equal(new URL(String(u)).hostname, 'fixture.invalid');
    const req = JSON.parse(String(init.body)) as Wire;
    requests.push(req);
    if (options.rejectSubset && req.toolConfig?.functionCallingConfig.mode === 'VALIDATED')
      return Response.json({ error: { message: 'unsupported selection' } }, { status: 400 });
    const parts = turns[requests.length - 1];
    assert.ok(parts, 'unexpected provider request');
    return stream(parts);
  });
  const local = Object.assign(new FixtureModel(), {
    providerStateVersion: 1 as const,
    ...(options.legacy
      ? {}
      : { bridgeReplayVersion: 1 as const, bridgeReplayProtocol: 'gemini-generate' as const }),
  });
  t.mock.method(local, 'call', driver.call.bind(driver));
  const s = await setup(local, { approvalTimeoutMs: 300000 });
  let fresh: Awaited<ReturnType<typeof createGateway>> | undefined;
  const current = () => fresh ?? s;
  t.after(async () => {
    await fresh?.app.close();
    await s.cleanup();
  });
  const host = builtin('list_files');
  if (options.large)
    host.capability.inputSchema = {
      ...host.capability.inputSchema,
      examples: ['x'.repeat(2_000_000)],
    };
  const a = agent({
    allowGraph: !!options.graph,
    tools: options.host ? [host] : [],
    ...(options.clientOnly
      ? { access: { modes: ['client'], defaultMode: 'client', approval: 'auto', trust: 'private' } }
      : {}),
  });
  s.store.publish('owner', makeBundle(a));
  const send = (b: Record<string, unknown>) =>
    current().app.inject({
      method: 'POST',
      url: '/v1/compat/responses',
      headers: { ...headers, ...(options.clientOnly ? { 'x-oaa-tool-boundary': 'client' } : {}) },
      payload: {
        model: a.id,
        tools: options.multiple ? [caller('inspect'), caller('check')] : [caller('inspect')],
        ...b,
      },
    });
  const park = async (choice?: unknown) => {
    const r = await send({ input: 'fixture', ...(choice ? { tool_choice: choice } : {}) });
    assert.equal(r.statusCode, 200, r.body);
    const id = String(r.headers['x-run-id']);
    assert.equal(current().store.run(id).status, 'requires_action');
    return {
      id,
      ids: (r.json().output as { type: string; call_id: string }[])
        .filter((x) => x.type === 'function_call')
        .map((x) => x.call_id),
    };
  };
  const submit = (id: string, call_id: string, none = false, output = 'confirmed') =>
    send({
      previous_response_id: id,
      input: [{ type: 'function_call_output', call_id, output }],
      ...(none ? { tool_choice: 'none' } : {}),
    });
  const reopen = async (overrides: Partial<typeof config> = {}) => {
    await current().app.close();
    fresh = await createGateway(
      s.config,
      new WorkerRuntime(
        s.runtime.config,
        new Map(),
        new Map([['fixture', new GeminiModel({ ...config, ...overrides }, 'fixture')]]),
      ),
    );
    await fresh.app.ready();
    fresh.kernel.start();
    return fresh;
  };
  return { s, current, requests, send, park, submit, reopen };
}

test('Gemini disables further calls without rewriting signed parts or adding an ID to an anonymous function response', async (t) => {
  const first = [
    { thought: true, text: 'private fixture' },
    signed(fc('inspect')),
    { thoughtSignature: 'dGFpbA==' },
  ];
  const f = await lab(t, [first, [done]]);
  const p = await f.park();
  const g = await f.reopen();
  await f.submit(p.id, p.ids[0]!, true);
  const run = g.store.run(p.id);
  assert.equal(run.status, 'completed', run.error?.code);
  assert.deepEqual(f.requests[1]?.tools, f.requests[0]?.tools);
  assert.deepEqual(f.requests[1]?.toolConfig?.functionCallingConfig, { mode: 'NONE' });
  assert.deepEqual(f.requests[1]?.contents, [
    ...f.requests[0]!.contents,
    { role: 'model', parts: first },
    { role: 'user', parts: [fr('inspect')] },
  ]);
  await f.submit(p.id, p.ids[0]!, true);
  assert.equal(f.requests.length, 2);
  assert.equal(g.store.approvals(p.id).length, 1);
});

test('a fresh forced Gemini hybrid turn restricts the callable names and can restore its local tool after restart without changing declarations', async (t) => {
  const first = [signed(fc('check', 'ext'))];
  const f = await lab(t, [first, [fc('list_files', 'local')], [done], [done]], {
    host: true,
    multiple: true,
  });
  const p = await f.park('required');
  assert.deepEqual(names(f.requests[0]!), ['list_files', 'inspect', 'check']);
  assert.deepEqual(f.requests[0]?.toolConfig?.functionCallingConfig, {
    mode: 'ANY',
    allowedFunctionNames: ['inspect', 'check'],
  });
  await f.reopen();
  await f.submit(p.id, p.ids[0]!);
  const run = f.current().store.run(p.id);
  assert.equal(run.status, 'completed', run.error?.code);
  assert.deepEqual(
    f
      .current()
      .store.steps(p.id)
      .map((s) => [s.name, s.status]),
    [
      ['check', 'completed'],
      ['list_files', 'completed'],
    ],
  );
  const again = await f.reopen();
  const r = await f.send({ previous_response_id: p.id, input: 'another turn' });
  assert.equal(again.store.run(String(r.headers['x-run-id'])).status, 'completed');
  for (const w of f.requests.slice(1)) {
    assert.deepEqual(w.tools, f.requests[0]?.tools);
    assert.deepEqual(w.contents.slice(0, 3), [
      ...f.requests[0]!.contents,
      { role: 'model', parts: first },
      { role: 'user', parts: [fr('check', 'ext')] },
    ]);
  }
  assert.equal(f.requests.length, 4);
  assert.equal(again.store.approvals(p.id).length, 1);
});

test('signed Gemini hybrid disable allows a natural answer or a published function without reauthorizing the caller', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'ext'))], [fc('list_files', 'local')], [done]], {
    host: true,
  });
  const p = await f.park();
  await f.submit(p.id, p.ids[0]!, true);
  assert.equal(f.s.store.run(p.id).status, 'completed', f.s.store.run(p.id).error?.code);
  for (const w of f.requests.slice(1)) {
    assert.deepEqual(w.tools, f.requests[0]?.tools);
    assert.deepEqual(w.toolConfig?.functionCallingConfig, {
      mode: 'VALIDATED',
      allowedFunctionNames: ['list_files'],
    });
  }
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => s.name),
    ['inspect', 'list_files'],
  );
});

test('the Gemini kernel refuses a forbidden sibling even when a fresh forced offer declared an eligible local tool', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'ext')), fc('list_files', 'local')]], {
    host: true,
  });
  const r = await f.send({ input: 'fixture', tool_choice: 'required' });
  const id = String(r.headers['x-run-id']);
  assert.equal(f.s.store.run(id).error?.code, 'tool_choice_unmet');
  assert.deepEqual(f.s.store.steps(id), []);
  assert.deepEqual(f.s.store.approvals(id), []);
  assert.equal(f.s.store.run(id).usage?.total_tokens, 6);
});

test('parallel Gemini returns supplied out of order wait for the complete group and retain native name/ID order', async (t) => {
  const first = [signed(fc('inspect')), fc('inspect', 'explicit'), fc('check')];
  const f = await lab(t, [first, [done]], { host: true, multiple: true });
  const p = await f.park();
  assert.equal(p.ids.length, 3);
  await f.submit(p.id, p.ids[2]!, true, 'third');
  await f.submit(p.id, p.ids[1]!, false, 'second');
  assert.equal(f.requests.length, 1);
  await f.reopen();
  await f.submit(p.id, p.ids[0]!, false, 'first');
  const run = f.current().store.run(p.id);
  assert.equal(run.status, 'completed', run.error?.code);
  assert.deepEqual(f.requests[1]?.contents.slice(-2), [
    { role: 'model', parts: first },
    {
      role: 'user',
      parts: [
        fr('inspect', undefined, 'first'),
        fr('inspect', 'explicit', 'second'),
        fr('check', undefined, 'third'),
      ],
    },
  ]);
  assert.deepEqual(f.requests[1]?.toolConfig?.functionCallingConfig, {
    mode: 'VALIDATED',
    allowedFunctionNames: ['list_files'],
  });
  assert.equal(f.current().store.approvals(p.id).length, 3);
  await f.submit(p.id, p.ids[2]!, true, 'third');
  assert.equal(f.requests.length, 2);
});

test('Gemini never predeclares host functions on the client-only boundary, even with required and graph enabled', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'outer'))], [fc('list_files', 'local')]], {
    host: true,
    graph: true,
    clientOnly: true,
  });
  const p = await f.park('required');
  await f.submit(p.id, p.ids[0]!, true);
  assert.equal(f.s.store.run(p.id).error?.code, 'tool_denied');
  assert.deepEqual(f.requests.map(names), [['inspect'], ['inspect']]);
  assert.equal(f.requests[1]?.toolConfig?.functionCallingConfig.mode, 'NONE');
  assert.equal(f.s.store.steps(p.id).length, 1);
});

test('a forced hybrid offer never asks Gemini to choose a graph instead of its caller', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'outer'))], [done]], { graph: true });
  const p = await f.park('required');
  assert.deepEqual(names(f.requests[0]!), ['inspect', 'execute_graph']);
  assert.deepEqual(f.requests[0]?.toolConfig?.functionCallingConfig, {
    mode: 'ANY',
    allowedFunctionNames: ['inspect'],
  });
  await f.submit(p.id, p.ids[0]!);
  assert.equal(f.s.store.run(p.id).status, 'completed');
});

test('a disabled Gemini plan containing a forbidden caller executes neither it nor the allowed local sibling', async (t) => {
  const f = await lab(
    t,
    [[signed(fc('inspect', 'one'))], [signed(fc('list_files', 'local')), fc('inspect', 'two')]],
    { host: true },
  );
  const p = await f.park();
  await f.submit(p.id, p.ids[0]!, true);
  assert.equal(f.s.store.run(p.id).error?.code, 'tool_denied');
  assert.equal(f.s.store.approvals(p.id).length, 1);
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => s.result?.value),
    ['confirmed'],
  );
});

test('Gemini endpoint rejection of VALIDATED does not retry a broader selection or repeat a confirmed result', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'one'))]], { host: true, rejectSubset: true });
  const p = await f.park();
  await f.submit(p.id, p.ids[0]!, true);
  assert.equal(f.s.store.run(p.id).error?.code, 'upstream_failed');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(
    f.s.store.steps(p.id).map((s) => s.result?.value),
    ['confirmed'],
  );
});

for (const opaque of [false, true]) {
  test(`a legacy caller-only Gemini checkpoint ${opaque ? 'refuses a signed declaration expansion' : 'can restore a local function after a verified plain prefix'}`, async (t) => {
    const first = fc('inspect', 'ext');
    const f = await lab(
      t,
      [[opaque ? signed(first) : first], [fc('list_files', 'inner')], [done]],
      { host: true, legacy: true },
    );
    const p = await f.park('required');
    assert.deepEqual(names(f.requests[0]!), ['inspect']);
    const g = await f.reopen();
    await f.submit(p.id, p.ids[0]!);
    if (opaque) {
      assert.equal(g.store.run(p.id).status, 'interrupted');
      assert.equal(g.store.run(p.id).error?.code, 'provider_state_unsupported');
      assert.equal(f.requests.length, 1);
    } else {
      assert.equal(g.store.run(p.id).status, 'completed', g.store.run(p.id).error?.code);
      assert.deepEqual(f.requests.map(names), [
        ['inspect'],
        ['list_files', 'inspect'],
        ['list_files', 'inspect'],
      ]);
      assert.deepEqual(
        g.store.steps(p.id).map((s) => s.name),
        ['inspect', 'list_files'],
      );
    }
    assert.equal(g.store.steps(p.id)[0]?.result?.value, 'confirmed');
    assert.equal(g.store.approvals(p.id).length, 1);
  });
}

test('an oversized initial Gemini offer leaves the first caller usable, then refuses an oversized plain expansion before dispatch', async (t) => {
  const f = await lab(t, [[fc('inspect', 'ext')]], { host: true, large: true });
  const p = await f.park('required');
  assert.deepEqual(names(f.requests[0]!), ['inspect']);
  await f.submit(p.id, p.ids[0]!);
  assert.equal(f.s.store.run(p.id).error?.code, 'context_limit');
  assert.equal(f.requests.length, 1);
  assert.equal(f.s.store.steps(p.id)[0]?.result?.value, 'confirmed');
});

test('a Gemini-only replay waits for a capable worker and resumes the original disabled run after upgrade', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'ext'))], [done]], { legacy: true });
  const p = await f.park();
  await f.submit(p.id, p.ids[0]!, true);
  assert.equal(f.s.store.run(p.id).error?.code, 'provider_state_unsupported');
  assert.equal(f.requests.length, 1);
  const g = await f.reopen();
  const resumed = await g.app.inject({
    method: 'POST',
    url: '/v1/runs/' + p.id + '/resume',
    headers,
    payload: {},
  });
  assert.ok(resumed.statusCode < 300, resumed.body);
  await waitFor(() => g.store.run(p.id).status === 'completed', 15000);
  assert.equal(f.requests.length, 2);
  assert.equal(g.store.steps(p.id)[0]?.result?.value, 'confirmed');
});

test('a legacy Gemini peer keeps serving a forced caller return when the effective catalog is unchanged', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'ext'))], [done]], { legacy: true });
  const p = await f.park('required');
  await f.submit(p.id, p.ids[0]!);
  assert.equal(f.s.store.run(p.id).status, 'completed', f.s.store.run(p.id).error?.code);
  assert.deepEqual(f.requests[1]?.tools, f.requests[0]?.tools);
  assert.equal(f.s.store.steps(p.id).length, 1);
});

test('changing the Gemini endpoint cannot reuse a signed checkpoint, even on a compatible worker', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'ext'))]], { host: true });
  const p = await f.park('required');
  const g = await f.reopen({ baseUrl: 'https://other.invalid' });
  await f.submit(p.id, p.ids[0]!);
  assert.equal(g.store.run(p.id).error?.code, 'provider_state_mismatch');
  assert.equal(f.requests.length, 1);
  assert.equal(g.store.steps(p.id)[0]?.result?.value, 'confirmed');
});

test('a changed caller contract cannot stand in for the previous Gemini grant', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'ext'))], [done]], { host: true });
  const p = await f.park('required');
  await f.submit(p.id, p.ids[0]!);
  const r = await f.send({
    previous_response_id: p.id,
    input: 'again',
    tools: [{ ...caller('inspect'), description: 'changed contract' }],
  });
  assert.equal(f.s.store.run(String(r.headers['x-run-id'])).error?.code, 'provider_state_mismatch');
  assert.equal(f.requests.length, 2);
  assert.equal(f.s.store.run(p.id).status, 'completed');
});

test('a named Gemini caller stays named in the presence of a signed history', async (t) => {
  const f = await lab(t, [[signed(fc('inspect', 'one'))], [done], [fc('check', 'two')]], {
    host: true,
    multiple: true,
  });
  const p = await f.park();
  await f.submit(p.id, p.ids[0]!, true);
  const r = await f.send({
    previous_response_id: p.id,
    input: 'next',
    tool_choice: { type: 'function', name: 'check' },
  });
  assert.equal(f.s.store.run(String(r.headers['x-run-id'])).status, 'requires_action');
  assert.deepEqual(f.requests[2]?.tools, f.requests[0]?.tools);
  assert.deepEqual(f.requests[2]?.toolConfig?.functionCallingConfig, {
    mode: 'ANY',
    allowedFunctionNames: ['check'],
  });
});

test('Gemini initialization is advisory on legacy or other-codec peers and uses only eligible manifest names on a matching peer', () => {
  const a = agent({ tools: [builtin('list_files'), builtin('read_file')], allowGraph: false });
  const bound = withClientBindings(a, [], { tools: [caller('inspect')], delivered: 0 });
  const w: Extract<Work, { kind: 'model' }> = {
    kind: 'model',
    ...bound,
    context: { runId: 'r', sessionId: 's', digest: 'd', owner: 'o', files: [] },
    messages: [{ role: 'user', content: 'fixture' }],
    controls: { toolChoice: { mode: 'required' } },
    geminiInitialOffer: { grant: 'a'.repeat(64), publishedNames: ['list_files'] },
  };
  const old = outboundWork(w, undefined);
  assert.ok(!('geminiInitialOffer' in old));
  const execution = { builtins: [], scripts: [], toolSelection: true, nativeModels: {} };
  const other = outboundWork(w, {
    ...execution,
    bridgeReplayProtocols: { fixture: 'openai-responses' },
  });
  assert.ok(!('geminiInitialOffer' in other));
  assert.equal(
    outboundWork(w, {
      ...execution,
      bridgeReplayProtocols: { fixture: 'gemini-generate' },
      traceContextVersion: 1,
    }),
    w,
  );
  assert.equal(modelWorkControls(w, bound.agent, 2, 'openai-responses')?.bridgeReplay, undefined);
  const r = modelWorkControls(w, bound.agent, 2, 'gemini-generate')?.bridgeReplay;
  assert.deepEqual(
    r?.published.map((t) => t.name),
    ['list_files'],
  );
  assert.deepEqual(
    r?.caller.map((t) => t.name),
    ['inspect'],
  );
  for (const partial of [
    { toolBoundary: 'client' as const },
    { controls: { toolChoice: { mode: 'auto' as const } } },
    { toolNames: ['list_files', 'inspect'] },
    { messages: [{ role: 'assistant' as const, content: 'already started' }] },
    { geminiInitialOffer: { ...w.geminiInitialOffer!, publishedNames: ['inspect'] } },
  ]) {
    assert.throws(
      () => modelWorkControls({ ...w, ...partial }, bound.agent, 2, 'gemini-generate'),
      { code: 'manifest_mismatch' },
    );
  }
});

test('Gemini replay checks direct function ownership, normalized IDs, arguments and completed calls before opening new work', () => {
  const call = { id: 'call_1_inspect', name: 'inspect', arguments: {} };
  checkGeminiToolProjection([signed(fc('inspect'))], [call], true);
  for (const [parts, calls] of [
    [[fc('inspect')], [{ ...call, id: 'different' }]],
    [[fc('inspect', 'explicit')], [call]],
    [[{ functionCall: { name: 'inspect', args: { n: 2 } } }], [call]],
    [[{ functionCall: { name: 'inspect', args: {}, willContinue: true } }], [call]],
    [[{ functionCall: { name: 'inspect', partialArgs: [{ jsonPath: '$.n' }] } }], [call]],
    [[fr('inspect')], []],
  ] as [Part[], (typeof call)[]][]) {
    assert.throws(() => checkGeminiToolProjection(parts, calls, true), {
      code: 'invalid_provider_state',
    });
  }
});
