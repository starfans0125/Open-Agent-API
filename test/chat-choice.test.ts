import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { providerSchema } from '../src/config/config.js';
import { OpenAIModel } from '../src/providers/models.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, setup } from './helpers.js';
type Json = Record<string, unknown>;
const choice = (delta: Json, finish_reason: string | null = null, index = 0) => ({
  index,
  delta,
  finish_reason,
});
const chunk = (...choices: Json[]) => ({ id: 'c1', choices });
const fn = (index: number, id: string, name: string, args: string) => ({
  index,
  id,
  type: 'function',
  function: { name, arguments: args },
});
const rawUsage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  usage = { input_tokens: 4, output_tokens: 2, total_tokens: 6 };
const trailer = { ...chunk(), usage: rawUsage };
const frame = (v: unknown) => 'data: ' + JSON.stringify(v) + '\n\n';
function driver(extra: Json = {}) {
  return new OpenAIModel(
    providerSchema.parse({
      kind: 'openai-chat',
      baseUrl: 'https://fixture.invalid/v1',
      apiKeyEnv: 'UNUSED',
      ...extra,
    }),
    'fixture',
  );
}
function run(
  t: TestContext,
  frames: Json[],
  { open = false, extra = {} }: { open?: boolean; extra?: Json } = {},
) {
  let c!: ReadableStreamDefaultController<Uint8Array>,
    cancelled = false;
  const deltas: string[] = [];
  const body = new ReadableStream<Uint8Array>({
    start(s) {
      c = s;
      for (const f of frames) s.enqueue(Buffer.from(frame(f)));
      if (!open) s.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  t.mock.method(globalThis, 'fetch', async (u: RequestInfo | URL) => {
    assert.equal(String(u), 'https://fixture.invalid/v1/chat/completions');
    return new Response(body);
  });
  const stop = new AbortController(),
    guard = setTimeout(() => stop.abort(), 5000);
  const result = driver(extra).call(
    agent(),
    [{ role: 'user', content: 'fixture' }],
    stop.signal,
    (s) => deltas.push(s),
  );
  void result.catch(() => {});
  t.after(async () => {
    clearTimeout(guard);
    stop.abort();
    await result.catch(() => {});
  });
  return {
    result,
    stop,
    body,
    deltas,
    send: (v: Json) => c.enqueue(Buffer.from(frame(v))),
    disconnect: () => c.error(new TypeError('fixture transport closed')),
    cancelled: () => cancelled,
  };
}

test('Chat follows choice zero across reordered chunks; alternate text and functions do not become the primary output', async (t) => {
  const bad = choice(
    { content: 'alternate', tool_calls: [fn(0, 'other', 'list_files', '{}')] },
    'tool_calls',
    1,
  );
  const r = run(t, [
    chunk(bad),
    chunk(bad, choice({ content: 'main' })),
    chunk(choice({ content: ' answer' }, 'stop')),
    trailer,
  ]);
  const out = await r.result;
  assert.equal(out.text, 'main answer');
  assert.deepEqual(r.deltas, ['main', ' answer']);
  assert.deepEqual(out.calls, []);
  assert.deepEqual(out.usage, usage);
});

test('parallel Chat tool fragments are bound to their native slots and returned in index order', async (t) => {
  const r = run(t, [
    chunk(choice({ tool_calls: [fn(1, 'second', 'in', '{"n":'), fn(0, 'first', 're', '{}')] })),
    chunk(
      choice(
        {
          tool_calls: [
            { index: 1, function: { name: 'spect', arguments: '2}' } },
            { index: 0, function: { name: 'ad' } },
          ],
        },
        'tool_calls',
      ),
    ),
    trailer,
  ]);
  const out = await r.result;
  assert.equal(out.finish, 'tool_calls');
  assert.deepEqual(out.calls, [
    { id: 'first', name: 'read', arguments: {} },
    { id: 'second', name: 'inspect', arguments: { n: 2 } },
  ]);
  assert.deepEqual(out.usage, usage);
});

test('a Chat length finish discards partial function JSON, keeps text and reads the actual usage trailer', async (t) => {
  const r = run(t, [
    chunk(choice({ content: 'partial', tool_calls: [fn(0, 'half', '', '{"path":')] }, 'length')),
    trailer,
  ]);
  const out = await r.result;
  assert.equal(out.finish, 'length');
  assert.equal(out.text, 'partial');
  assert.deepEqual(out.calls, []);
  assert.deepEqual(out.usage, usage);
});

for (const [label, frames, code] of [
  [
    'ambiguous choices',
    [chunk({ delta: { content: 'a' } }, { delta: { content: 'b' }, finish_reason: 'stop' })],
    'invalid_model_result',
  ],
  [
    'duplicate primary',
    [chunk(choice({ content: 'a' }, 'stop'), choice({ content: 'b' }, 'stop'))],
    'invalid_model_result',
  ],
  [
    'foreign completion ID',
    [chunk(choice({ content: 'a' })), { ...chunk(choice({ content: 'b' }, 'stop')), id: 'c2' }],
    'invalid_model_result',
  ],
  ['alternate only', [chunk(choice({ content: 'other' }, 'stop', 1))], 'upstream_truncated'],
  [
    'changed function ID',
    [
      chunk(choice({ tool_calls: [fn(0, 'a', 'inspect', '')] })),
      chunk(choice({ tool_calls: [fn(0, 'b', '', '{}')] }, 'tool_calls')),
    ],
    'invalid_model_result',
  ],
  [
    'duplicate function IDs',
    [
      chunk(
        choice(
          { tool_calls: [fn(0, 'one', 'read', '{}'), fn(1, 'one', 'list', '{}')] },
          'tool_calls',
        ),
      ),
    ],
    'invalid_model_result',
  ],
  [
    'duplicate slots in the same delta',
    [
      chunk(
        choice(
          { tool_calls: [fn(0, 'one', 'read', '{'), { index: 0, function: { arguments: '}' } }] },
          'tool_calls',
        ),
      ),
    ],
    'invalid_model_result',
  ],
  [
    'missing function name',
    [chunk(choice({ tool_calls: [fn(0, 'one', '', '{}')] }, 'tool_calls'))],
    'invalid_model_result',
  ],
  [
    'missing function slot',
    [chunk(choice({ tool_calls: [fn(1, 'one', 'inspect', '{}')] }, 'tool_calls'))],
    'invalid_model_result',
  ],
  [
    'unconfirmed function plan',
    [chunk(choice({ tool_calls: [fn(0, 'one', 'inspect', '{}')] }, 'stop'))],
    'invalid_model_result',
  ],
  ['empty function finish', [chunk(choice({}, 'tool_calls'))], 'invalid_model_result'],
  [
    'content filter followed by another finish',
    [
      chunk(choice({ tool_calls: [fn(0, 'one', 'inspect', '{}')] }, 'content_filter')),
      chunk(choice({}, 'tool_calls')),
    ],
    'upstream_incomplete',
  ],
  [
    'inconsistent usage',
    [
      chunk(choice({ content: 'hello' }, 'stop')),
      { ...chunk(), usage: { ...rawUsage, total_tokens: 1 } },
    ],
    'invalid_model_result',
  ],
  [
    'unindexed primary after an alternate',
    [
      chunk(choice({ content: 'other' }, null, 1)),
      chunk({ delta: { content: 'ambiguous' }, finish_reason: 'stop' }),
    ],
    'invalid_model_result',
  ],
  [
    'alternate after an unindexed proposal',
    [
      chunk({ delta: { tool_calls: [fn(0, 'one', 'read', '{}')] } }),
      chunk(choice({ content: 'other' }, null, 1)),
      chunk(choice({}, 'tool_calls')),
    ],
    'invalid_model_result',
  ],
  [
    'anonymous fragment in a parallel plan',
    [
      chunk(choice({ tool_calls: [{ function: { arguments: '{}' } }] })),
      chunk(
        choice(
          { tool_calls: [fn(0, 'one', 'read', ''), fn(1, 'two', 'list', '{}')] },
          'tool_calls',
        ),
      ),
    ],
    'invalid_model_result',
  ],
  [
    'foreign accounting trailer',
    [chunk(choice({ content: 'hello' }, 'stop')), { ...trailer, id: 'another' }],
    'invalid_model_result',
  ],
  [
    'explicit service failure after a proposed plan',
    [
      chunk(choice({ tool_calls: [fn(0, 'one', 'inspect', '{}')] }, 'tool_calls')),
      { error: { message: 'failed' } },
    ],
    'upstream_incomplete',
  ],
] as [string, Json[], string][]) {
  test(`Chat cannot admit a result with ${label}`, async (t) => {
    await assert.rejects(run(t, frames).result, { code });
  });
}

test('a single unnamed choice and slot can finish a name supplied after its first delta', async (t) => {
  const r = run(t, [
    chunk({ delta: { tool_calls: [{ id: 'one', function: { name: '', arguments: '' } }] } }),
    chunk({
      delta: { tool_calls: [{ function: { name: 'inspect', arguments: '{}' } }] },
      finish_reason: 'tool_calls',
    }),
  ]);
  assert.deepEqual((await r.result).calls, [{ id: 'one', name: 'inspect', arguments: {} }]);
});

test('identified parallel Chat slots can receive later fragments by unique call ID', async (t) => {
  const r = run(t, [
    chunk(choice({ tool_calls: [fn(0, 'a', 'read', '{'), fn(1, 'b', 'list', '{')] })),
    chunk(
      choice(
        {
          tool_calls: [
            { id: 'b', function: { arguments: '"v":2}' } },
            { id: 'a', function: { arguments: '"v":1}' } },
          ],
        },
        'tool_calls',
      ),
    ),
    trailer,
  ]);
  assert.deepEqual((await r.result).calls, [
    { id: 'a', name: 'read', arguments: { v: 1 } },
    { id: 'b', name: 'list', arguments: { v: 2 } },
  ]);
});

test('the sealed primary cannot acquire later deltas or functions while waiting for requested accounting', async (t) => {
  const r = run(t, [chunk(choice({ content: 'accepted' }, 'stop'))], { open: true });
  let settled = false;
  void r.result.then(
    () => {
      settled = true;
    },
    () => {},
  );
  await tick();
  assert.equal(settled, false);
  r.send(
    chunk(choice({ content: 'late', tool_calls: [fn(0, 'late', 'inspect', '{}')] }, 'tool_calls')),
  );
  r.send(trailer);
  await tick();
  assert.equal(settled, true, 'A confirmed finish and usage need no further socket trailer.');
  const out = await r.result;
  assert.equal(out.finish, 'stop');
  assert.deepEqual(out.calls, []);
  assert.deepEqual(r.deltas, ['accepted']);
  assert.deepEqual(out.usage, usage);
  assert.equal(r.cancelled(), true);
  assert.equal(r.body.locked, false);
});

test('Chat can hand off immediately when usage was not requested', async (t) => {
  const r = run(t, [chunk(choice({ content: 'done' }, 'stop'))], {
    open: true,
    extra: { streamUsage: false },
  });
  let settled = false;
  void r.result.then(
    () => {
      settled = true;
    },
    () => {},
  );
  await tick();
  assert.equal(settled, true);
  assert.equal((await r.result).usage, null);
  assert.equal(r.cancelled(), true);
});

test('a missing Chat accounting trailer ends with unknown usage, not an earlier provisional count or a lost answer', async (t) => {
  const r = run(
    t,
    [
      { ...chunk(choice({ content: 'part' })), usage: rawUsage },
      chunk(choice({ content: 'ial' }, 'stop')),
    ],
    { open: true, extra: { timeoutMs: 60 } },
  );
  const out = await r.result;
  assert.equal(out.text, 'partial');
  assert.equal(out.usage, null);
  assert.equal(r.cancelled(), true);
});

test('caller cancellation is not the optional Chat accounting deadline', async (t) => {
  const r = run(t, [chunk(choice({ tool_calls: [fn(0, 'one', 'inspect', '{}')] }, 'tool_calls'))], {
    open: true,
  });
  await tick();
  r.stop.abort();
  await assert.rejects(r.result, { code: 'cancelled' });
});

for (const sealed of [false, true]) {
  test(`transport loss ${sealed ? 'after' : 'before'} the chosen Chat finish is not a usage receipt`, async (t) => {
    const r = run(t, [chunk(choice({ content: 'observed' }, sealed ? 'stop' : null))], {
      open: true,
    });
    await tick();
    r.disconnect();
    if (sealed) {
      const out = await r.result;
      assert.equal(out.text, 'observed');
      assert.equal(out.usage, null);
    } else await assert.rejects(r.result, { code: 'upstream_failed' });
  });
}

for (const length of [false, true]) {
  test(`oversized Chat function fragments ${length ? 'do not hide length and usage' : 'cannot produce an executable call'}`, async (t) => {
    const r = run(t, [
      chunk(
        choice(
          { tool_calls: [fn(0, 'one', 'inspect', 'x'.repeat(1_048_577))] },
          length ? 'length' : 'tool_calls',
        ),
      ),
      trailer,
    ]);
    if (length) {
      const out = await r.result;
      assert.equal(out.finish, 'length');
      assert.deepEqual(out.calls, []);
      assert.deepEqual(out.usage, usage);
    } else await assert.rejects(r.result, { code: 'tool_arguments_too_large' });
  });
}

for (const length of [false, true]) {
  test(`the gateway ${length ? 'records truncation without executing a partial call' : 'does not dispatch a tool from an alternate Chat choice'}`, async (t) => {
    const model = driver();
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async (u: RequestInfo | URL) => {
      assert.equal(String(u), 'https://fixture.invalid/v1/chat/completions');
      requests++;
      const frames =
        requests > 1
          ? [chunk(choice({ content: 'unexpected' }, 'stop'))]
          : length
            ? [
                chunk(
                  choice(
                    { content: 'part', tool_calls: [fn(0, 'one', 'list_files', '{')] },
                    'length',
                  ),
                ),
              ]
            : [
                chunk(
                  choice({ tool_calls: [fn(0, 'alternate', 'list_files', '{}')] }, 'tool_calls', 1),
                ),
                chunk(choice({ content: 'primary' }, 'stop')),
              ];
      return new Response([...frames, trailer].map(frame).join('') + 'data: [DONE]\n\n');
    });
    const local = new FixtureModel();
    t.mock.method(local, 'call', model.call.bind(model));
    const s = await setup(local);
    t.after(() => s.cleanup());
    const a = agent({ allowGraph: false, tools: [builtin('list_files')] });
    s.store.publish('owner', makeBundle(a));
    const r = await s.request('POST', '/v1/invoke', {
      agent: a.id,
      input: 'fixture',
      background: true,
    });
    const end = await s.kernel.wait(r.json().id);
    assert.equal(end.status, length ? 'incomplete' : 'completed', end.error?.code);
    assert.equal(end.error?.code, length ? 'max_output_tokens' : undefined);
    assert.deepEqual(
      end.output.map((m) => m.text),
      [length ? 'part' : 'primary'],
    );
    assert.deepEqual(end.usage, usage);
    assert.deepEqual(s.store.steps(end.id), []);
    assert.equal(requests, 1);
  });
}
