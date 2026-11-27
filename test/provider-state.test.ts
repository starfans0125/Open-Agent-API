import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { providerSchema } from '../src/config/config.js';
import type { ProviderTurnState } from '../src/core/contracts.js';
import { sha } from '../src/core/util.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';
import { AnthropicModel, GeminiModel, type ModelDriver } from '../src/providers/models.js';
import {
  captureProviderState,
  replayProviderState,
  StreamedProviderItems,
  validateProviderState,
} from '../src/providers/provider-state.js';
import { agent, FixtureModel, setup, token, waitFor } from './helpers.js';

const limit = 2_000_000;
const projection = { text: 'ready', calls: [{ id: 'c', name: 'inspect', arguments: { n: 1 } }] };
const state = (items: ProviderTurnState['items']): ProviderTurnState => ({
  format: 'oaa.provider-turn.v1',
  protocol: 'openai-responses',
  target: 'a'.repeat(64),
  prefix: 'b'.repeat(64),
  projection: sha(JSON.stringify(projection)),
  items,
});
const tooLarge = { code: 'provider_state_too_large', status: 413 };
const invalid = { code: 'invalid_provider_state', status: 502 };

test('streamed replay admission defers a refusal and stops reading opaque fields after byte overflow', () => {
  const items = new StreamedProviderItems('gemini-generate');
  assert.equal(items.appendOwned({ text: 'first' }), true);
  assert.equal(items.appendOwned({ signature: 'x'.repeat(limit) }), false);
  let reads = 0;
  assert.equal(
    items.appendOwned({
      get later() {
        reads++;
        return 'not needed';
      },
    }),
    false,
  );
  assert.equal(reads, 0);
  assert.throws(() => items.finish(), tooLarge);
});

test('large source frames reserve space without charging unrelated bytes to native state', () => {
  const part = { signature: 'x'.repeat(20_000) };
  const wire = Buffer.byteLength(JSON.stringify({ ignored: 'z'.repeat(1_200_000), parts: [part] }));
  const items = new StreamedProviderItems('openai-responses');
  assert.equal(items.appendOwned(part, wire), true);
  assert.equal(items.appendOwned({ ...part }, wire), true);
  const fill = { text: '' };
  fill.text = 'y'.repeat(limit - Buffer.byteLength(JSON.stringify(state([part, part, fill]))));
  assert.equal(items.appendOwned(fill), true);
  assert.equal(Buffer.byteLength(JSON.stringify(state(items.finish()))), limit);
  assert.equal(items.appendOwned({}), false);
  assert.throws(() => items.finish(), tooLarge);

  const counted = new StreamedProviderItems('openai-responses');
  assert.equal(counted.appendOwned(part, wire), true);
  for (let i = 1; i < 4096; i++) assert.equal(counted.appendOwned({}), true);
  assert.equal(counted.appendOwned({}), false);
  assert.equal(counted.appendOwned({ text: 'x'.repeat(1_000_000) }), false);
  assert.throws(() => counted.finish(), invalid);
  assert.equal(counted.appendOwned({ text: 'x'.repeat(1_000_000) }), false);
  assert.throws(() => counted.finish(), tooLarge);
});

test('compact numbers in the source frame do not hide an oversized normalized native state', () => {
  const part = {
    ...Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['n' + i, 1e20])),
    signature: '',
  };
  part.signature = 'x'.repeat(limit + 1 - Buffer.byteLength(JSON.stringify(state([part]))));
  const wire = JSON.stringify({ parts: [part] }).replaceAll('100000000000000000000', '1e20');
  assert.ok(Buffer.byteLength(wire) < limit - 400);
  const items = new StreamedProviderItems('openai-responses');
  assert.equal(items.appendOwned(JSON.parse(wire).parts[0], Buffer.byteLength(wire)), false);
  assert.throws(() => items.finish(), tooLarge);
});

test('provider state accepts the exact UTF-8 boundary and stops reading at the first proven overflow', () => {
  const item = { text: '"\\\n\u6c34\u{1f680}\ud800' };
  const exact = state([item]);
  item.text += 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(exact)));
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), limit);
  assert.deepEqual(validateProviderState(exact, projection), exact);
  item.text += 'x';
  assert.throws(() => validateProviderState(exact, projection), tooLarge);
  let reads = 0;
  exact.items.push({
    get later() {
      reads++;
      return 'unused';
    },
  });
  assert.throws(() => validateProviderState(exact, projection), tooLarge);
  assert.equal(reads, 0);
});

test('the provider state admitted, returned and replayed is the same detached JSON observation', () => {
  const body = { label: 'original' };
  let reads = 0;
  const result = validateProviderState(
    state([
      {
        get payload() {
          reads++;
          return reads === 1 ? body : { label: 'changed' };
        },
      },
    ]),
    projection,
  );
  body.label = 'edited';
  assert.equal(reads, 1);
  assert.deepEqual(result.items, [{ payload: { label: 'original' } }]);
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)));
});

test('invalid provider envelopes and non-JSON data keep their typed errors', () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const value of [
    undefined,
    null,
    [],
    state([cycle]),
    state([{ n: 1n }]),
    { ...state([]), extra: undefined },
    { ...state([]), toJSON: () => state([]) },
    { ...state([]), format: 'future' },
    { ...state([]), items: [null] },
    { ...state([]), projection: '0'.repeat(64) },
  ])
    assert.throws(() => validateProviderState(value, projection), invalid);
});

test('a compact raw number cannot grow past the state budget when stored as normal JSON', () => {
  const raw = (JSON as JSON & { rawJSON: (v: string) => unknown }).rawJSON;
  const item = { n: raw('1e20'), text: '' },
    value = state([item]);
  const growth = JSON.stringify(1e20).length - '1e20'.length;
  item.text = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(value)) - growth);
  const stable = validateProviderState(value, projection);
  assert.equal(stable.items[0]!.n, 1e20);
  assert.equal(Buffer.byteLength(JSON.stringify(stable)), limit);
  item.text += 'x';
  assert.throws(() => validateProviderState(value, projection), tooLarge);
});

for (const [protocol, item] of [
  ['openai-responses', { type: 'reasoning', encrypted_content: 'fixture-opaque' }],
  ['anthropic-messages', { type: 'thinking', thinking: 'fixture', signature: 'fixture-opaque' }],
  [
    'gemini-generate',
    { thoughtSignature: 'fixture-opaque', functionCall: { name: 'inspect', args: { n: 1 } } },
  ],
] as const)
  test(
    'native state keeps its binding and opaque items across a JSON checkpoint: ' + protocol,
    () => {
      const config = providerSchema.parse({
        kind: protocol,
        baseUrl: 'https://fixture.invalid',
        apiKeyEnv: 'UNUSED',
      });
      const definition = agent(),
        prefix = { input: ['fixture'], tools: [] };
      const captured = captureProviderState(config, definition, prefix, [item], projection);
      const message = {
        role: 'assistant' as const,
        content: projection.text,
        tool_calls: projection.calls,
        providerState: JSON.parse(JSON.stringify(captured)) as ProviderTurnState,
      };
      const restored = replayProviderState(config, definition, prefix, message);
      assert.deepEqual(restored, [item]);
      assert.notEqual(restored![0], message.providerState.items[0]);
      assert.throws(() => replayProviderState(config, definition, {}, message), {
        code: 'provider_state_mismatch',
        status: 409,
      });
      assert.throws(
        () => replayProviderState(config, { ...definition, model: 'different' }, prefix, message),
        { code: 'provider_state_mismatch', status: 409 },
      );
      assert.throws(
        () => replayProviderState(config, definition, prefix, { ...message, content: 'different' }),
        invalid,
      );
    },
  );

function gatewayWithDriver(t: TestContext, driver: ModelDriver) {
  const local = Object.assign(new FixtureModel(), { providerStateVersion: 1 as const });
  t.mock.method(local, 'call', driver.call.bind(driver));
  return setup(local, { approvalTimeoutMs: 300_000 });
}

async function geminiGateway(t: TestContext, original: Record<string, unknown>[]) {
  const config = providerSchema.parse({
    kind: 'gemini-generate',
    baseUrl: 'https://fixture.invalid',
    apiKeyEnv: 'UNUSED',
  });
  const bodies: { contents: { role: string; parts: Record<string, unknown>[] }[] }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init: RequestInit) => {
    assert.equal(new URL(String(input)).hostname, 'fixture.invalid');
    bodies.push(JSON.parse(String(init.body)));
    const parts = bodies.length === 1 ? original : [{ text: 'received' }];
    const event = {
      candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
    };
    return new Response('data: ' + JSON.stringify(event) + '\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const s = await gatewayWithDriver(t, new GeminiModel(config, 'fixture'));
  return { s, config, bodies };
}

test('an oversized native turn cannot park, persist a proposal, or dispatch its tool', async (t) => {
  const { s, bodies } = await geminiGateway(t, [
    {
      thoughtSignature: 'x'.repeat(limit),
      functionCall: { id: 'c', name: 'list_files', args: {} },
    },
  ]);
  t.after(s.cleanup);
  const a = agent({ tools: [builtin('list_files')] });
  s.store.publish('owner', makeBundle(a));
  const accepted = await s.request('POST', '/v1/invoke', {
    agent: a.id,
    input: 'fixture',
    background: true,
  });
  assert.ok(accepted.statusCode < 300, accepted.body);
  const run = await s.kernel.wait(accepted.json().id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error?.code, 'provider_state_too_large');
  assert.equal(bodies.length, 1);
  assert.deepEqual(s.store.steps(run.id), []);
  assert.deepEqual(s.store.approvals(run.id), []);
  assert.equal(run.checkpoint.pending?.length ?? 0, 0);
  assert.ok(!run.checkpoint.messages.some((m) => m.providerState || m.tool_calls?.length));
});

async function reopenCallerTool(
  t: TestContext,
  s: Awaited<ReturnType<typeof setup>>,
  makeDriver: () => ModelDriver,
  original: Record<string, unknown>[],
) {
  let reopened: Awaited<ReturnType<typeof createGateway>> | undefined;
  t.after(async () => {
    await reopened?.app.close();
    await s.cleanup();
  });
  const a = agent();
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
  assert.equal(first.statusCode, 200, first.body);
  const id = String(first.headers['x-run-id']);
  const call = first.json().choices[0].message.tool_calls[0].id as string;
  assert.deepEqual(s.store.run(id).checkpoint.messages.at(-1)?.providerState?.items, original);
  await s.app.close();
  reopened = await createGateway(
    s.config,
    new WorkerRuntime(s.runtime.config, new Map(), new Map([['fixture', makeDriver()]])),
  );
  const g = reopened;
  await g.app.ready();
  g.kernel.start();
  assert.equal(g.store.run(id).status, 'requires_action');
  assert.ok(
    await g.kernel.resolveClientTools(g.auth.authenticate('Bearer ' + token), [
      { call_id: call, output: 'ok' },
    ]),
  );
  await waitFor(
    () => ['completed', 'failed', 'interrupted'].includes(g.store.run(id).status),
    30_000,
  );
  const run = g.store.run(id);
  assert.equal(run.status, 'completed', run.error?.code);
  assert.equal(run.output.at(-1)?.text, 'received');
  assert.deepEqual(
    g.store.steps(id).map((step) => step.status),
    ['completed'],
  );
}

test('a parked caller tool reopens from SQLite and sends the original native parts on its next request', async (t) => {
  const original = [
    { thoughtSignature: 'fixture-opaque', functionCall: { id: 'c', name: 'inspect', args: {} } },
  ];
  const { s, config, bodies } = await geminiGateway(t, original);
  await reopenCallerTool(t, s, () => new GeminiModel(config, 'fixture'), original);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1]!.contents.find((m) => m.role === 'model')?.parts, original);
  assert.deepEqual(bodies[1]!.contents.at(-1)?.parts, [
    { functionResponse: { id: 'c', name: 'inspect', response: { result: 'ok' } } },
  ]);
});

test('Anthropic citation order and block ownership survive a parked tool and SQLite restart', async (t) => {
  const config = providerSchema.parse({
    kind: 'anthropic-messages',
    baseUrl: 'https://fixture.invalid',
    apiKeyEnv: 'UNUSED',
  });
  const driver = () => new AnthropicModel(config, 'fixture');
  const citation = (document_index: number, cited_text: string) => ({
    type: 'char_location',
    document_index,
    cited_text,
    start_char_index: 0,
    end_char_index: 1,
  });
  const seed = citation(0, 'seed'),
    left = citation(1, 'left quote'),
    right = citation(2, 'right quote');
  const thinking = {
    type: 'thinking',
    thinking: 'private fixture',
    signature: 'fixture-signature',
  };
  const plain = { type: 'text', text: 'plain' };
  const tool = { type: 'tool_use', id: 'c', name: 'inspect', input: {} };
  const open = (index: number, content_block: Record<string, unknown>) => ({
    type: 'content_block_start',
    index,
    content_block,
  });
  const close = (index: number) => ({ type: 'content_block_stop', index });
  const cite = (index: number, value: Record<string, unknown>) => ({
    type: 'content_block_delta',
    index,
    delta: { type: 'citations_delta', citation: value },
  });
  const first = [
    open(0, thinking),
    close(0),
    open(1, { type: 'text', text: 'left', citations: [seed] }),
    open(2, { type: 'text', text: 'right', citations: null }),
    cite(2, right),
    cite(1, left),
    cite(1, left),
    close(2),
    close(1),
    open(3, plain),
    close(3),
    open(4, tool),
    close(4),
  ];
  const original = [
    thinking,
    { type: 'text', text: 'left', citations: [seed, left, left] },
    { type: 'text', text: 'right', citations: [right] },
    plain,
    tool,
  ];
  const bodies: { messages: { role: string; content: Record<string, unknown>[] }[] }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init: RequestInit) => {
    assert.equal(new URL(String(input)).hostname, 'fixture.invalid');
    bodies.push(JSON.parse(String(init.body)));
    const parked = bodies.length === 1;
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } },
      ...(parked ? first : [open(0, { type: 'text', text: 'received' }), close(0)]),
      {
        type: 'message_delta',
        delta: { stop_reason: parked ? 'tool_use' : 'end_turn' },
        usage: { output_tokens: 2 },
      },
      { type: 'message_stop' },
    ];
    return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const s = await gatewayWithDriver(t, driver());
  await reopenCallerTool(t, s, driver, original);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1]!.messages.find((m) => m.role === 'assistant')?.content, original);
  assert.deepEqual(bodies[1]!.messages.at(-1)?.content, [
    { type: 'tool_result', tool_use_id: 'c', content: 'ok' },
  ]);
});
