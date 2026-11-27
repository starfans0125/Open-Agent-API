import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AnthropicModel, GeminiModel } from '../src/providers/models.js';
import { providerSchema } from '../src/config/config.js';
import { Fault } from '../src/core/util.js';
import { agent, FixtureModel, setup, waitFor } from './helpers.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';

const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const start = { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 0 } } };
const textStart = {
  type: 'content_block_start',
  index: 0,
  content_block: { type: 'text', text: '' },
};
const textDelta = {
  type: 'content_block_delta',
  index: 0,
  delta: { type: 'text_delta', text: 'partial' },
};
const blockStop = { type: 'content_block_stop', index: 0 };
const stop = { type: 'message_stop' };
const cite = (citation: unknown, index = 0) => ({
  type: 'content_block_delta',
  index,
  delta: { type: 'citations_delta', citation },
});
const reason = (value: string) => ({
  type: 'message_delta',
  delta: { stop_reason: value },
  usage: { output_tokens: 3 },
});
const candidate = (parts: unknown[], finishReason?: string) => ({
  candidates: [
    { index: 0, content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) },
  ],
});
const isFault = (code: string) => (error: unknown) => error instanceof Fault && error.code === code;

function call(
  t: TestContext,
  kind: 'anthropic-messages' | 'gemini-generate',
  events: unknown[],
  closed = true,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(events.map(frame).join('')));
      if (closed) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  );
  const config = providerSchema.parse({
    kind,
    baseUrl: 'https://fixture.invalid',
    apiKeyEnv: 'UNUSED',
    timeoutMs: options.timeoutMs ?? 1000,
  });
  const model =
    kind === 'anthropic-messages'
      ? new AnthropicModel(config, 'fixture')
      : new GeminiModel(config, 'fixture');
  const deltas: string[] = [];
  return {
    result: model.call(
      agent(),
      [{ role: 'user', content: 'fixture' }],
      options.signal ?? new AbortController().signal,
      (text) => deltas.push(text),
    ),
    deltas,
    cancelled: () => cancelled,
  };
}

test('Gemini partial text without finishReason is truncated, not successful', async (t) => {
  const run = call(t, 'gemini-generate', [candidate([{ text: 'partial' }])]);
  await assert.rejects(run.result, isFault('upstream_truncated'));
  assert.deepEqual(run.deltas, ['partial']);
});

for (const finish of ['SAFETY', 'RECITATION', 'MALFORMED_FUNCTION_CALL', 'OTHER', 'FUTURE_REASON'])
  test(`Gemini ${finish} cannot dispatch returned tool calls`, async (t) => {
    await assert.rejects(
      call(t, 'gemini-generate', [
        candidate(
          [{ functionCall: { id: 'call', name: 'write_file', args: { path: 'x', content: 'x' } } }],
          finish,
        ),
      ]).result,
      isFault('upstream_incomplete'),
    );
  });

test('Gemini prompt blocking is not a transport failure eligible for cascade', async (t) => {
  await assert.rejects(
    call(t, 'gemini-generate', [{ promptFeedback: { blockReason: 'SAFETY' } }]).result,
    isFault('upstream_incomplete'),
  );
});

test('Gemini thought text is not exposed as answer text', async (t) => {
  const run = call(t, 'gemini-generate', [
    candidate([{ text: 'internal', thought: true }, { text: 'answer' }], 'STOP'),
  ]);
  assert.equal((await run.result).text, 'answer');
  assert.deepEqual(run.deltas, ['answer']);
});

test('Gemini rejects invalid token accounting instead of poisoning run budgets', async (t) => {
  await assert.rejects(
    call(t, 'gemini-generate', [
      {
        ...candidate([{ text: 'answer' }], 'STOP'),
        usageMetadata: { promptTokenCount: -10, candidatesTokenCount: 1, totalTokenCount: -9 },
      },
    ]).result,
    isFault('invalid_model_result'),
  );
});

test('Anthropic stop_reason without message_stop is a truncated stream', async (t) => {
  await assert.rejects(
    call(t, 'anthropic-messages', [start, textStart, textDelta, blockStop, reason('end_turn')])
      .result,
    isFault('upstream_truncated'),
  );
});

test('Anthropic rejects malformed or misaddressed citation deltas before returning a result', async (t) => {
  for (const events of [
    [textStart, cite(null)],
    [textStart, cite([])],
    [textStart, cite({}, 1)],
    [textStart, blockStop, cite({})],
    [{ ...textStart, content_block: { type: 'thinking', thinking: '' } }, cite({})],
    [{ ...textStart, content_block: { type: 'text', text: '', citations: {} } }, cite({})],
  ])
    await assert.rejects(
      call(t, 'anthropic-messages', [start, ...events, blockStop, reason('max_tokens'), stop])
        .result,
      { code: 'invalid_model_result', status: 502 },
    );
});

test('oversized Anthropic citations cannot be replayed, but do not turn truncation into a size error', async (t) => {
  const blocks = [
    start,
    textStart,
    textDelta,
    cite({ type: 'char_location', cited_text: 'x'.repeat(2_000_000) }),
    blockStop,
  ];
  await assert.rejects(
    call(t, 'anthropic-messages', [...blocks, reason('end_turn'), stop], true, {
      timeoutMs: 30_000,
    }).result,
    { code: 'provider_state_too_large', status: 413 },
  );
  const truncated = await call(
    t,
    'anthropic-messages',
    [...blocks, reason('max_tokens'), stop],
    true,
    { timeoutMs: 30_000 },
  ).result;
  assert.equal(truncated.finish, 'length');
  assert.equal(truncated.text, 'partial');
  assert.deepEqual(truncated.calls, []);
  assert.equal(truncated.usage?.total_tokens, 15);
  assert.equal(truncated.providerState, undefined);
});

for (const finish of ['refusal', 'pause_turn', 'future_reason'])
  test(`Anthropic ${finish} is not an ordinary completed answer`, async (t) => {
    await assert.rejects(
      call(t, 'anthropic-messages', [start, textStart, textDelta, blockStop, reason(finish), stop])
        .result,
      isFault('upstream_incomplete'),
    );
  });

test('Anthropic incomplete content blocks cannot be committed as a model turn', async (t) => {
  await assert.rejects(
    call(t, 'anthropic-messages', [start, textStart, textDelta, reason('end_turn'), stop]).result,
    isFault('invalid_model_result'),
  );
});

test('Anthropic terminal message releases a connection that stays open', async (t) => {
  const run = call(
    t,
    'anthropic-messages',
    [start, textStart, textDelta, blockStop, reason('end_turn'), stop],
    false,
  );
  const outcome = await Promise.race([
    run.result,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('terminal stream was not released')), 100);
      timer.unref();
    }),
  ]);
  assert.equal(outcome.text, 'partial');
  assert.deepEqual(outcome.usage, { input_tokens: 12, output_tokens: 3, total_tokens: 15 });
  assert.equal(run.cancelled(), true);
});

for (const kind of ['anthropic-messages', 'gemini-generate'] as const) {
  test(`${kind} distinguishes provider timeout from user cancellation and closes idle bodies`, async (t) => {
    const guard = setTimeout(() => {}, 2000);
    try {
      const timedOut = call(t, kind, [], false, { timeoutMs: 100 });
      await assert.rejects(timedOut.result, isFault('upstream_timeout'));
      assert.equal(timedOut.cancelled(), true);
      const controller = new AbortController();
      const cancelled = call(t, kind, [], false, { signal: controller.signal });
      const rejected = assert.rejects(cancelled.result, isFault('cancelled'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller.abort();
      await rejected;
      assert.equal(cancelled.cancelled(), true);
    } finally {
      clearTimeout(guard);
    }
  });
}

test('Gemini token truncation discards partial tool arguments instead of producing executable calls', async (t) => {
  const result = await call(t, 'gemini-generate', [
    candidate(
      [{ text: 'partial' }, { functionCall: { name: 'write_file', args: 'unfinished' } }],
      'MAX_TOKENS',
    ),
  ]).result;
  assert.equal(result.finish, 'length');
  assert.deepEqual(result.calls, []);
});

const nativeLimit = 2_000_000;
const finalUsage = {
  usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
};
const gemini = (t: TestContext, events: unknown[]) =>
  call(t, 'gemini-generate', events, true, { timeoutMs: 30_000 });

test('Gemini no longer copies replay-only parts once the native turn cannot fit', async (t) => {
  const large = 'x'.repeat(750_000);
  const chunks = Array.from({ length: 4 }, (_, i) =>
    candidate([
      {
        thought: true,
        text: 'private fixture',
        thoughtSignature: large,
        partMetadata: { i },
      },
    ]),
  );
  const copy = structuredClone;
  let lateClones = 0;
  t.mock.method(globalThis, 'structuredClone', (...args: Parameters<typeof copy>) => {
    const value = args[0] as { partMetadata?: { i?: number } } | null;
    if (value?.partMetadata?.i === 3) lateClones++;
    return copy(...args);
  });
  for (const finish of ['STOP', 'MAX_TOKENS']) {
    const run = gemini(t, [...chunks, candidate([{ text: 'shown' }], finish), finalUsage]);
    if (finish === 'STOP')
      await assert.rejects(run.result, { code: 'provider_state_too_large', status: 413 });
    else {
      const result = await run.result;
      assert.equal(result.finish, 'length');
      assert.equal(result.text, 'shown');
      assert.deepEqual(result.calls, []);
      assert.equal(result.providerState, undefined);
      assert.deepEqual(result.usage, { input_tokens: 7, output_tokens: 3, total_tokens: 10 });
    }
    assert.deepEqual(run.deltas, ['shown']);
  }
  const truncated = await gemini(t, [
    candidate([{ thoughtSignature: large, partMetadata: { i: 3 } }], 'MAX_TOKENS'),
    finalUsage,
  ]).result;
  assert.equal(truncated.finish, 'length');
  assert.equal(truncated.providerState, undefined);
  assert.equal(lateClones, 0);
});

test('trailing Gemini signatures count at the exact native UTF-8 boundary after STOP', async (t) => {
  const args = { key: { n: 1 } };
  const done = [
    candidate([{ functionCall: { id: 'c', name: 'inspect', args } }]),
    candidate([{ functionCall: { name: 'followup' } }], 'STOP'),
  ];
  const signature = '\u6c34\u{1f680}\ud800\n"';
  const trailing = (padding: number) =>
    candidate([{ thoughtSignature: signature + 'x'.repeat(padding) }]);
  const small = await gemini(t, [...done, trailing(0)]).result;
  const room = nativeLimit - Buffer.byteLength(JSON.stringify(small.providerState));
  const exact = await gemini(t, [...done, trailing(room), finalUsage]).result;
  assert.equal(exact.finish, 'tool_calls');
  assert.equal(Buffer.byteLength(JSON.stringify(exact.providerState)), nativeLimit);
  assert.equal(exact.providerState?.items[2]?.thoughtSignature, signature + 'x'.repeat(room));
  assert.deepEqual(
    exact.calls.map((c) => c.id),
    ['c', 'call_2_followup'],
  );
  exact.calls[0]!.arguments.key = 0;
  assert.deepEqual(exact.providerState?.items[0]?.functionCall, { id: 'c', name: 'inspect', args });
  assert.equal(exact.usage?.total_tokens, 10);
  await assert.rejects(gemini(t, [...done, trailing(room + 1)]).result, {
    code: 'provider_state_too_large',
    status: 413,
  });
});

test('Gemini item-count overflow preserves the byte limit and finish reason precedence', async (t) => {
  const full = candidate(Array.from({ length: 4096 }, () => ({})));
  const exact = await gemini(t, [full, candidate([], 'STOP')]).result;
  assert.equal(exact.providerState?.items.length, 4096);
  await assert.rejects(gemini(t, [full, candidate([{}], 'STOP')]).result, {
    code: 'invalid_provider_state',
    status: 502,
  });
  const excess = candidate([{ thoughtSignature: 'x'.repeat(nativeLimit) }]);
  await assert.rejects(gemini(t, [full, candidate([{}]), excess, candidate([], 'STOP')]).result, {
    code: 'provider_state_too_large',
    status: 413,
  });
  const cut = await gemini(t, [full, candidate([{}]), excess, candidate([], 'MAX_TOKENS')]).result;
  assert.equal(cut.finish, 'length');
  assert.equal(cut.providerState, undefined);
});

test('a dropped Gemini replay buffer does not hide stream or function-call errors', async (t) => {
  const first = candidate([{ functionCall: { name: 'inspect', args: {} } }]);
  const large = candidate([{ thoughtSignature: 'x'.repeat(nativeLimit) }]);
  const duplicate = candidate([
    { functionCall: { name: 'inspect', id: 'call_1_inspect', args: {} } },
  ]);
  const bad = candidate([{ functionCall: { name: 'inspect', args: [] } }]);
  for (const [tail, code] of [
    [[], 'upstream_truncated'],
    [[candidate([], 'SAFETY')], 'upstream_incomplete'],
    [[{ error: { message: 'fixture' } }], 'upstream_failed'],
    [[candidate([], 'STOP'), { usageMetadata: { promptTokenCount: -1 } }], 'invalid_model_result'],
    [[candidate([], 'STOP'), candidate([{ text: 'too late' }])], 'invalid_model_result'],
    [[candidate([], 'STOP'), candidate([], 'MAX_TOKENS')], 'invalid_model_result'],
    [[candidate([{ functionCall: [] }], 'MAX_TOKENS')], 'invalid_model_result'],
  ] as const)
    await assert.rejects(gemini(t, [first, large, ...tail]).result, { code });
  await assert.rejects(gemini(t, [first, large, duplicate, candidate([], 'STOP')]).result, {
    code: 'invalid_model_result',
    message: 'Gemini returned duplicate function call IDs.',
  });
  await assert.rejects(gemini(t, [first, large, duplicate, bad, candidate([], 'STOP')]).result, {
    code: 'invalid_model_result',
    message: 'Gemini returned an invalid function call.',
  });
  const cut = await gemini(t, [
    first,
    large,
    duplicate,
    bad,
    candidate([], 'MAX_TOKENS'),
    finalUsage,
  ]).result;
  assert.equal(cut.finish, 'length');
  assert.deepEqual(cut.calls, []);
  assert.equal(cut.usage?.total_tokens, 10);
});

test('a Gemini stream with discarded state still observes cancellation and closes the body', async (t) => {
  const controller = new AbortController();
  const run = call(
    t,
    'gemini-generate',
    [candidate([{ thoughtSignature: 'x'.repeat(nativeLimit) }]), candidate([{ text: 'seen' }])],
    false,
    { signal: controller.signal, timeoutMs: 30_000 },
  );
  const rejected = assert.rejects(run.result, { code: 'cancelled', status: 409 });
  await waitFor(() => run.deltas.includes('seen'), 10_000);
  controller.abort();
  await rejected;
  assert.equal(run.cancelled(), true);
});

test('Anthropic context truncation retains usage without parsing incomplete tool arguments', async (t) => {
  const result = await call(t, 'anthropic-messages', [
    start,
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'tool', name: 'write_file', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"path":' },
    },
    blockStop,
    reason('model_context_window_exceeded'),
    stop,
  ]).result;
  assert.equal(result.finish, 'length');
  assert.deepEqual(result.calls, []);
  assert.equal(result.usage?.total_tokens, 15);
});

test('missing usage is not converted into a fabricated zero-token measurement', async (t) => {
  const result = await call(t, 'anthropic-messages', [
    { type: 'message_start', message: {} },
    textStart,
    textDelta,
    blockStop,
    reason('end_turn'),
    stop,
  ]).result;
  assert.equal(result.text, 'partial');
  assert.equal(result.usage, null);
});

test('duplicate Gemini function IDs and non-object inputs are rejected before dispatch', async (t) => {
  for (const parts of [
    [
      { functionCall: { id: 'same', name: 'read', args: {} } },
      { functionCall: { id: 'same', name: 'write', args: {} } },
    ],
    [{ functionCall: { name: 'write', args: ['invalid'] } }],
  ])
    await assert.rejects(
      call(t, 'gemini-generate', [candidate(parts, 'STOP')]).result,
      isFault('invalid_model_result'),
    );
});

test('provider refusal remains a failed API run without tool dispatch or automatic route cascade', async (t) => {
  let requests = 0,
    fallbacks = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return new Response(
      frame(
        candidate(
          [
            {
              functionCall: {
                name: 'memory_write',
                args: { key: 'must-not-execute', value: 'fixture' },
              },
            },
          ],
          'SAFETY',
        ),
      ),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  const driver = new GeminiModel(
    providerSchema.parse({
      kind: 'gemini-generate',
      baseUrl: 'https://fixture.invalid',
      apiKeyEnv: 'UNUSED',
    }),
    'fixture',
  );
  const s = await setup(
    new FixtureModel(async (definition, messages, signal) => {
      if (definition.model === 'fallback') {
        fallbacks++;
        return { text: 'unexpected fallback' };
      }
      return await driver.call(definition, messages, signal, () => {});
    }),
  );
  try {
    s.store.publish(
      'owner',
      makeBundle(
        agent({
          tools: [builtin('memory_write')],
          routes: [
            { id: 'primary', provider: 'fixture', model: 'primary', priority: 0 },
            { id: 'fallback', provider: 'fixture', model: 'fallback', priority: 1 },
          ],
        }),
      ),
    );
    const accepted = await s.request('POST', '/v1/invoke', {
      agent: 'agent/test',
      input: 'fixture',
      model: 'auto',
      background: true,
    });
    assert.ok(accepted.statusCode < 300, accepted.body);
    const run = await s.kernel.wait(accepted.json().id);
    assert.equal(run.status, 'failed');
    assert.equal(run.error?.code, 'upstream_incomplete');
    assert.equal(run.route.id, 'primary');
    assert.equal(requests, 1);
    assert.equal(fallbacks, 0);
    assert.deepEqual(s.store.steps(run.id), []);
  } finally {
    await s.cleanup();
  }
});

test('malformed Gemini payload shapes fail as protocol errors, not retryable transport errors', async (t) => {
  for (const value of [
    { candidates: {} },
    { candidates: [null] },
    candidate([null], 'STOP'),
    candidate([{ text: 123 }], 'STOP'),
    candidate([{ functionCall: 'bad' }], 'STOP'),
  ])
    await assert.rejects(
      call(t, 'gemini-generate', [value]).result,
      isFault('invalid_model_result'),
    );
});

test('Anthropic cannot silently drop malformed deltas or coerce primitive tool arguments', async (t) => {
  await assert.rejects(
    call(t, 'anthropic-messages', [
      start,
      textStart,
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 123 } },
      blockStop,
      reason('end_turn'),
      stop,
    ]).result,
    isFault('invalid_model_result'),
  );
  await assert.rejects(
    call(t, 'anthropic-messages', [
      start,
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 't', name: 'write', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '123' },
      },
      blockStop,
      reason('tool_use'),
      stop,
    ]).result,
    isFault('invalid_model_result'),
  );
});

test('Anthropic appends citation deltas without repeatedly copying the existing citation list', async (t) => {
  // Citations belong to one text block: the 4,096-item native block limit is not a citation limit.
  const citations = Array.from({ length: 4097 }, (_, i) => ({
    type: 'char_location',
    document_index: 0,
    start_char_index: i,
    end_char_index: i + 1,
    cited_text: 'citation-prefix-fixture-' + i,
  }));
  const events = [
    start,
    textStart,
    textDelta,
    ...citations.map((c) => cite(c)),
    blockStop,
    reason('end_turn'),
    stop,
  ];
  const iterator = Array.prototype[Symbol.iterator];
  let prefixVisits = 0;
  let result: Awaited<ReturnType<AnthropicModel['call']>>;
  try {
    // Count this fixture's prefix visits in the isolated test process, not elapsed time.
    Array.prototype[Symbol.iterator] = function (this: { cited_text?: string }[]) {
      if (this.length < citations.length && this[0]?.cited_text === citations[0]!.cited_text)
        prefixVisits += this.length;
      return iterator.call(this);
    };
    result = await call(t, 'anthropic-messages', events, true, { timeoutMs: 30_000 }).result;
  } finally {
    Array.prototype[Symbol.iterator] = iterator;
  }
  assert.ok(prefixVisits <= citations.length, 'prior citation entries revisited: ' + prefixVisits);
  assert.equal(result.finish, 'stop');
  assert.equal(result.text, 'partial');
  assert.deepEqual(result.providerState?.items, [{ type: 'text', text: 'partial', citations }]);
});
