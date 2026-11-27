import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { providerSchema } from '../src/config/config.js';
import { OpenAIModel } from '../src/providers/models.js';
import { agent, FixtureModel, setup, token } from './helpers.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';

type Item = Record<string, unknown>;
const message = (text: string) => ({
  type: 'message',
  role: 'assistant',
  id: 'msg',
  content: [{ type: 'output_text', text }],
});
const call = (id: string, name = 'inspect') => ({
  type: 'function_call',
  id: 'fc_' + id,
  call_id: id,
  name,
  arguments: '{}',
  status: 'completed',
});
const usage = { input_tokens: 4, output_tokens: 2, total_tokens: 6 };
const completed = (output: Item[], fields: Item = {}) => ({
  type: 'response.completed',
  response: { id: 'resp_one', status: 'completed', output, usage, ...fields },
});
const incomplete = (reason: unknown, output: Item[]) => ({
  type: 'response.incomplete',
  response: { id: 'resp_one', status: 'incomplete', incomplete_details: { reason }, output, usage },
});
const delta = (text: string) => ({ type: 'response.output_text.delta', delta: text });
const frame = (data: unknown) => 'data: ' + JSON.stringify(data) + '\n\n';
const handler = () =>
  new OpenAIModel(
    providerSchema.parse({
      kind: 'openai-responses',
      baseUrl: 'https://fixture.invalid/v1',
      apiKeyEnv: 'UNUSED',
    }),
    'fixture',
  );

function run(
  t: TestContext,
  wire: string,
  opts: { open?: boolean; cancelAck?: Promise<void> } = {},
) {
  const stop = new AbortController(),
    deltas: string[] = [];
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(Buffer.from(wire));
      if (!opts.open) c.close();
    },
    cancel() {
      cancelled++;
      return opts.cancelAck;
    },
  });
  t.mock.method(globalThis, 'fetch', async (u: RequestInfo | URL) => {
    assert.equal(String(u), 'https://fixture.invalid/v1/responses');
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
  const output = handler().call(agent(), [{ role: 'user', content: 'fixture' }], stop.signal, (x) =>
    deltas.push(x),
  );
  void output.catch(() => {});
  t.after(async () => {
    stop.abort();
    await output.catch(() => {});
  });
  return { stop, output, body, deltas, cancelled: () => cancelled };
}

async function gateway(t: TestContext, reply: (turn: number) => Response, host = false) {
  const driver = handler(),
    bodies: Item[] = [];
  t.mock.method(globalThis, 'fetch', async (u: RequestInfo | URL, i: RequestInit) => {
    assert.equal(String(u), 'https://fixture.invalid/v1/responses');
    bodies.push(JSON.parse(String(i.body)));
    return reply(bodies.length);
  });
  const local = Object.assign(new FixtureModel(), {
    providerStateVersion: 1 as const,
    bridgeReplayVersion: 1 as const,
    bridgeReplayProtocol: 'openai-responses' as const,
  });
  t.mock.method(local, 'call', driver.call.bind(driver));
  const s = await setup(local, { approvalTimeoutMs: 300000 });
  t.after(() => s.cleanup());
  const a = agent({
    allowGraph: false,
    tools: host ? [builtin('list_files')] : [],
    limits: { ...agent().limits, timeoutMs: 5000 },
  });
  s.store.publish('owner', makeBundle(a));
  const invoke = async () => {
    const r = await s.request('POST', '/v1/invoke', {
      agent: a.id,
      input: 'fixture',
      background: true,
    });
    assert.ok(r.statusCode < 300, r.body);
    return s.kernel.wait(r.json().id);
  };
  return { a, s, invoke, bodies };
}

test('Responses hands off completed output and releases its reader even while transport cleanup is outstanding', async (t) => {
  const reason = { type: 'reasoning', id: 'rs', summary: [], encrypted_content: 'opaque-fixture' };
  const items = [reason, message('hello'), call('native')],
    ack = Promise.withResolvers<void>();
  const r = run(t, [delta('hello'), completed(items)].map(frame).join(''), {
    open: true,
    cancelAck: ack.promise,
  });
  let settled = false;
  void r.output.then(
    () => {
      settled = true;
    },
    () => {},
  );
  try {
    await tick();
    assert.equal(
      settled,
      true,
      'A complete semantic event must not wait for EOF or a cancellation acknowledgement.',
    );
    const out = await r.output;
    assert.deepEqual(out.providerState?.items, items);
    assert.equal(out.text, 'hello');
    assert.deepEqual(out.usage, usage);
    assert.equal(out.finish, 'tool_calls');
    assert.deepEqual(out.calls, [{ id: 'native', name: 'inspect', arguments: {} }]);
    assert.deepEqual(r.deltas, ['hello']);
    assert.equal(r.cancelled(), 1);
    assert.equal(r.body.locked, false);
  } finally {
    ack.resolve();
    r.stop.abort();
  }
});

test('a first terminal event cannot be overwritten by trailing text, failure or a different function in the same chunk', async (t) => {
  const events = [
    delta('first'),
    completed([message('first'), call('one')]),
    delta('late'),
    completed([call('two')]),
    { type: 'error', message: 'late' },
  ];
  const r = run(t, events.map(frame).join(''));
  const out = await r.output;
  assert.deepEqual(r.deltas, ['first']);
  assert.equal(out.text, 'first');
  assert.deepEqual(
    out.calls.map((c) => c.id),
    ['one'],
  );
  assert.deepEqual(out.providerState?.items, [message('first'), call('one')]);
});

test('a terminal snapshot supplies only the missing text suffix to both gateway output and the checkpoint', async (t) => {
  const { invoke } = await gateway(
    t,
    () =>
      new Response([delta('first'), completed([message('first and last')])].map(frame).join('')),
  );
  const end = await invoke();
  assert.equal(end.status, 'completed', end.error?.code);
  assert.deepEqual(
    end.output.map((m) => m.text),
    ['first and last'],
  );
  assert.equal(end.checkpoint.messages.at(-1)?.content, 'first and last');
  assert.deepEqual(end.usage, usage);
});

test('conflicting terminal text does not certify tool calls for a different visible transcript', async (t) => {
  const r = run(
    t,
    [delta('first'), completed([message('other'), call('one')])].map(frame).join(''),
  );
  await assert.rejects(r.output, { code: 'invalid_model_result' });
  assert.deepEqual(r.deltas, ['first']);
});

test('interleaved indexed output is delivered in final item and content order without duplicating its live prefix', async (t) => {
  const items = [
    { ...message('Aa'), id: 'a' },
    { ...message('Bb'), id: 'b' },
  ];
  const at = (i: number, id: string, s: string) => ({
    ...delta(s),
    output_index: i,
    content_index: 0,
    item_id: id,
  });
  const r = run(
    t,
    [at(0, 'a', 'A'), at(1, 'b', 'B'), at(0, 'a', 'a'), at(1, 'b', 'b'), completed(items)]
      .map(frame)
      .join(''),
  );
  const out = await r.output;
  assert.equal(out.text, 'AaBb');
  assert.equal(r.deltas[0], 'A');
  assert.equal(r.deltas.join(''), out.text);
  assert.deepEqual(out.providerState?.items, items);
});

test('ordinary indexed deltas after reasoning and across consecutive parts keep streaming before the terminal', async (t) => {
  const first = { type: 'reasoning', id: 'r', summary: [], encrypted_content: 'fixture' };
  const at = (i: number, s: string) => ({
    ...delta(s),
    output_index: 1,
    content_index: i,
    item_id: 'msg',
  });
  const wire = [
    { type: 'response.output_item.done', output_index: 0, item: first },
    at(0, 'ab'),
    {
      type: 'response.content_part.done',
      output_index: 1,
      content_index: 0,
      item_id: 'msg',
      part: { type: 'output_text', text: 'ab' },
    },
    at(1, 'cd'),
  ]
    .map(frame)
    .join('');
  const r = run(t, wire, { open: true });
  await tick();
  assert.deepEqual(r.deltas, ['ab', 'cd']);
  r.stop.abort();
  await assert.rejects(r.output, { code: 'cancelled' });
});

test('an item-done notification without the full item waits for the final snapshot to order later text', async (t) => {
  const r = run(
    t,
    [
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } },
      { ...delta('second'), output_index: 1, content_index: 0 },
      completed([message('first'), { ...message('second'), id: 'other' }]),
    ]
      .map(frame)
      .join(''),
  );
  const out = await r.output;
  assert.equal(out.text, 'firstsecond');
  assert.deepEqual(r.deltas, ['firstsecond']);
});

test('token truncation keeps the reported text and usage without parsing or saving partial tool proposals', async (t) => {
  const items = [
    message('part'),
    { type: 'function_call', arguments: '{"unfinished":', status: 'in_progress' },
  ];
  const terminal = incomplete('max_output_tokens', items);
  const r = run(t, frame(terminal), { open: true });
  let settled = false;
  void r.output.then(
    () => {
      settled = true;
    },
    () => {},
  );
  await tick();
  assert.equal(settled, true);
  const out = await r.output;
  assert.equal(out.finish, 'length');
  assert.equal(out.text, 'part');
  assert.deepEqual(out.usage, usage);
  assert.deepEqual(out.calls, []);
  assert.equal(out.providerState, undefined);
  assert.equal(out.providerItems, undefined);
  assert.equal(r.cancelled(), 1);
});

test('a token-limited snapshot may omit an already observed text suffix without erasing it', async (t) => {
  const r = run(
    t,
    [delta('partial text'), incomplete('max_output_tokens', [message('par')])].map(frame).join(''),
  );
  const out = await r.output;
  assert.equal(out.finish, 'length');
  assert.equal(out.text, 'partial text');
  assert.deepEqual(out.usage, usage);
  assert.deepEqual(r.deltas, ['partial text']);
  assert.equal(out.providerState, undefined);
});

for (const reason of ['content_filter', 'max_messages', 'steered', 'new_reason', undefined]) {
  test(`incomplete reason ${String(reason)} is not a token-limit observation or an executable plan`, async (t) => {
    const r = run(t, frame(incomplete(reason, [call('one')])));
    await assert.rejects(r.output, { code: 'upstream_incomplete' });
  });
}

for (const [label, wire, code] of [
  [
    'contradictory completed status',
    frame(completed([call('one')], { status: 'in_progress' })),
    'invalid_model_result',
  ],
  [
    'error on a purported success',
    frame(completed([call('one')], { error: { message: 'not completed' } })),
    'invalid_model_result',
  ],
  [
    'conflicting error in the terminal envelope',
    frame({ ...completed([call('one')]), error: { message: 'uncertain' } }),
    'invalid_model_result',
  ],
  [
    'conflicting event name',
    'event: response.incomplete\n' + frame(completed([call('one')])),
    'invalid_model_result',
  ],
  [
    'mismatched response ID',
    frame({ type: 'response.created', response: { id: 'resp_other' } }) +
      frame(completed([call('one')])),
    'invalid_model_result',
  ],
  [
    'lost response ID after creation',
    frame({ type: 'response.created', response: { id: 'original' } }) +
      frame({ type: 'response.completed', response: { output: [call('one')] } }),
    'invalid_model_result',
  ],
  [
    'only an item ID instead of a function call ID',
    frame(completed([{ ...call('one'), call_id: undefined }])),
    'invalid_model_result',
  ],
  [
    'invalid text delta',
    frame({ type: 'response.output_text.delta', delta: { text: 'not a string' } }) +
      frame(completed([call('one')])),
    'invalid_model_result',
  ],
  [
    'failed envelope identified by SSE',
    'event: error\n' + frame(completed([call('one')])),
    'upstream_failed',
  ],
  [
    'upstream cancellation',
    frame({ type: 'response.cancelled', response: { status: 'cancelled' } }),
    'upstream_incomplete',
  ],
  [
    'only an item done',
    frame({ type: 'response.output_item.done', item: call('one') }) + 'data: [DONE]\n\n',
    'upstream_truncated',
  ],
  [
    'terminal without a blank line',
    frame(completed([call('one')])).trimEnd() + '\n',
    'upstream_truncated',
  ],
  [
    'invalid scalar usage',
    frame(completed([call('one')], { usage: { ...usage, input_tokens: -1 } })),
    'invalid_model_result',
  ],
  [
    'contradictory usage',
    frame(completed([call('one')], { usage: { ...usage, total_tokens: 5 } })),
    'invalid_model_result',
  ],
] as const) {
  test(`Responses fails without a dispatchable result: ${label}`, async (t) => {
    await assert.rejects(run(t, wire).output, { code });
  });
}

test('a completed event alone is sufficient for compatible endpoints that omit status or usage', async (t) => {
  const r = run(
    t,
    frame({ type: 'response.completed', response: { output: [message('answer')] } }),
  );
  const out = await r.output;
  assert.equal(out.finish, 'stop');
  assert.equal(out.text, 'answer');
  assert.equal(out.usage, null);
});

test('the incomplete event type works without a duplicated status; partial token counts remain unknown', async (t) => {
  const r = run(
    t,
    frame({
      type: 'response.incomplete',
      response: {
        output: [call('one')],
        usage: { output_tokens: 2 },
        incomplete_details: { reason: 'max_output_tokens' },
      },
    }),
  );
  const out = await r.output;
  assert.equal(out.finish, 'length');
  assert.deepEqual(out.calls, []);
  assert.equal(out.usage, null);
});

test('cancellation before the terminal discards pending calls and releases the stream', async (t) => {
  const r = run(
    t,
    [
      delta('partial'),
      { type: 'response.function_call_arguments.done', arguments: '{}', item_id: 'fc_1' },
    ]
      .map(frame)
      .join(''),
    { open: true },
  );
  await tick();
  r.stop.abort();
  await assert.rejects(r.output, { code: 'cancelled' });
  assert.deepEqual(r.deltas, ['partial']);
  assert.equal(r.cancelled(), 1);
  assert.equal(r.body.locked, false);
});

test('an incomplete HTTP turn publishes partial text and confirmed usage without persisting a tool plan', async (t) => {
  const { s, invoke, bodies } = await gateway(
    t,
    () =>
      new Response(
        [
          delta('visible'),
          incomplete('max_output_tokens', [
            message('visible'),
            { ...call('one', 'list_files'), arguments: '{', status: 'incomplete' },
          ]),
        ]
          .map(frame)
          .join(''),
      ),
    true,
  );
  const end = await invoke();
  assert.equal(end.status, 'incomplete');
  assert.equal(end.error?.code, 'max_output_tokens');
  assert.deepEqual(end.usage, usage);
  assert.deepEqual(
    end.output.map((x) => x.text),
    ['visible'],
  );
  assert.equal(bodies.length, 1);
  assert.deepEqual(s.store.steps(end.id), []);
  assert.ok(!end.checkpoint.messages.some((m) => m.providerState));
});

test('a gateway can park and resume exactly once while each upstream keeps its response body open', async (t) => {
  const closed: number[] = [];
  const { a, s, bodies } = await gateway(t, (turn) => {
    assert.ok(turn <= 2);
    const event = completed(turn === 1 ? [call('original')] : [message('done')]);
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(Buffer.from(frame(event)));
        },
        cancel() {
          closed.push(turn);
        },
      }),
    );
  });
  const request = (payload: Item) =>
    s.request(
      'POST',
      '/v1/compat/responses',
      {
        model: a.id,
        tools: [
          { type: 'function', name: 'inspect', parameters: { type: 'object', properties: {} } },
        ],
        ...payload,
      },
      token,
      { 'x-oaa-client-tools': 'bridge' },
    );
  const first = await request({ input: 'fixture' });
  assert.equal(first.statusCode, 200, first.body);
  const id = String(first.headers['x-run-id']);
  assert.equal(s.store.run(id).status, 'requires_action');
  assert.deepEqual(closed, [1]);
  const returned = {
    previous_response_id: id,
    input: [
      {
        type: 'function_call_output',
        call_id: first.json().output[0].call_id,
        output: 'confirmed',
      },
    ],
  };
  await request(returned);
  const end = s.store.run(id);
  assert.equal(end.status, 'completed', end.error?.code);
  assert.deepEqual(
    end.output.map((m) => m.text),
    ['done'],
  );
  assert.deepEqual(end.usage, { input_tokens: 8, output_tokens: 4, total_tokens: 12 });
  assert.deepEqual((bodies[1]!.input as Item[]).slice(-2), [
    call('original'),
    { type: 'function_call_output', call_id: 'original', output: 'confirmed' },
  ]);
  await request(returned);
  assert.deepEqual(closed, [1, 2]);
  assert.equal(bodies.length, 2);
  assert.equal(s.store.approvals(id).length, 1);
  assert.deepEqual(
    s.store.steps(id).map((x) => [x.name, x.result?.value]),
    [['inspect', 'confirmed']],
  );
});

test('an incomplete function in a purported completed batch cannot start either sibling in the gateway', async (t) => {
  const { s, bodies, invoke } = await gateway(
    t,
    (turn) => {
      const items =
        turn === 1
          ? [call('first', 'list_files'), { ...call('second', 'list_files'), status: 'incomplete' }]
          : [message('done')];
      return new Response(frame(completed(items)), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    true,
  );
  const end = await invoke();
  assert.equal(end.error?.code, 'invalid_model_result');
  assert.deepEqual(s.store.steps(end.id), []);
  assert.deepEqual(s.store.approvals(end.id), []);
  assert.equal(bodies.length, 1);
});
