import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelMessage } from '../src/core/contracts.js';
import { LIMITS } from '../src/core/limits.js';
import { baseModelInstructions, toolReplyContext } from '../src/kernel/model-context.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, setup, token, waitFor } from './helpers.js';

async function returnBatch(
  replies: string[],
  input = 'fixture',
  limits: { maxTurns?: number; maxTotalTokens?: number } = {},
) {
  const s = await setup(
    new FixtureModel((_agent, messages) =>
      messages.some((m) => m.role === 'tool')
        ? { text: 'done' }
        : {
            calls: replies.map((_, i) => ({ id: 'c' + i, name: 'inspect', arguments: {} })),
          },
    ),
    { approvalTimeoutMs: 30_000 },
  );
  try {
    const definition = agent({ id: 'agent/context', tools: [] });
    Object.assign(definition.limits, { maxTurns: 5 }, limits);
    s.store.publish('owner', makeBundle(definition));
    const first = await s.request(
      'POST',
      '/v1/compat/chat/completions',
      {
        model: definition.id,
        messages: [{ role: 'user', content: input }],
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
    const id = String(first.headers['x-run-id']);
    const calls: { id: string }[] = first.json().choices[0].message.tool_calls;
    assert.equal(calls.length, replies.length);
    const before = s.store.run(id).checkpoint.messages;
    assert.ok(
      await s.kernel.resolveClientTools(
        s.auth.authenticate('Bearer ' + token),
        calls.map((call, i) => ({ call_id: call.id, output: replies[i]! })),
      ),
    );
    await waitFor(() => ['failed', 'completed', 'incomplete'].includes(s.store.run(id).status));
    const run = s.store.run(id);
    assert.deepEqual(
      s.store.steps(id).map((step) => step.status),
      replies.map(() => 'completed'),
    );
    return { run, before, modelCalls: s.driver.calls };
  } finally {
    await s.cleanup();
  }
}

test('individually valid replies that exceed the context together never enter the stored conversation', async () => {
  const { run, before, modelCalls } = await returnBatch(Array(3).fill('x'.repeat(700_000)));
  assert.equal(run.error?.code, 'context_limit');
  assert.equal(modelCalls, 1);
  assert.equal(run.checkpoint.messages.length, before.length);
  assert.deepEqual(run.checkpoint.messages, before);
});

test('context admission includes existing history and the JSON escaping of tool text', async () => {
  const { run, before, modelCalls } = await returnBatch(
    Array(2).fill('\n'.repeat(460_000)),
    'u'.repeat(170_000),
  );
  assert.equal(run.error?.code, 'context_limit');
  assert.equal(modelCalls, 1);
  assert.equal(run.checkpoint.messages.length, before.length);
});

test('exhausted model limits keep their existing error without saving unusable tool replies', async () => {
  for (const [limits, code] of [
    [{ maxTurns: 1 }, 'turn_limit'],
    [{ maxTotalTokens: 15 }, 'token_budget'],
  ] as const) {
    const { run, before, modelCalls } = await returnBatch(
      Array(3).fill('x'.repeat(700_000)),
      'fixture',
      limits,
    );
    assert.equal(run.error?.code, code);
    assert.equal(modelCalls, 1);
    assert.equal(run.checkpoint.messages.length, before.length);
  }
});

test('aggregate admission matches native UTF-8 JSON at the exact pinned or mandatory prompt boundary', () => {
  const instructions = 'Do not trim.\n\u6c34';
  const messages: ModelMessage[] = [
    { role: 'user', content: '\u{1f680}\ud800\n' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'a', name: 'inspect', arguments: { note: '"\n' } }],
      providerItems: [{ type: 'opaque', extra: [null, true] }, { other: 1e20 }],
    },
  ];
  const id = 'call"\n\u{1f680}';
  for (const pin of [undefined, '', 'pinned\n\udc00\u6c34']) {
    const system = { role: 'system', content: pin ?? baseModelInstructions(instructions) };
    const reply = { role: 'tool', tool_call_id: id, content: '\n\u6c34' };
    const bytes = Buffer.byteLength(JSON.stringify([system, ...messages, reply]));
    const exact = reply.content + 'x'.repeat(LIMITS.contextBytes - bytes);
    const reserve = () => toolReplyContext({ messages, modelInstructions: pin }, instructions);
    reserve()(id, exact);
    assert.throws(() => reserve()(id, exact + 'x'), { code: 'context_limit', status: 409 });
  }
});

test('an admissible batch still reaches the next turn in call order', async () => {
  const replies = ['first', 'second', 'third'];
  const { run, modelCalls } = await returnBatch(replies);
  assert.equal(run.status, 'completed');
  assert.equal(modelCalls, 2);
  assert.deepEqual(
    run.checkpoint.messages.filter((m) => m.role === 'tool').map((m) => m.content),
    replies,
  );
});
