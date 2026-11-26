import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelMessage } from '../src/core/contracts.js';
import { LIMITS } from '../src/core/limits.js';
import { sha } from '../src/core/util.js';
import { baseModelInstructions, modelContextWitness } from '../src/kernel/model-context.js';
import { FixtureModel, researchBundle, setup, token, waitFor } from './helpers.js';

for (const mode of ['exact', 'over', 'superseded', 'lost-ack'] as const) {
  test(`the exact dynamic system prompt is checked before recording a model attempt: ${mode}`, async (t) => {
    const extra = mode === 'exact' ? 0 : 1;
    let system = '';
    const s = await setup(
      new FixtureModel((_agent, messages) => {
        if (messages.some((m) => m.role === 'tool')) return { text: 'done' };
        system = messages[0]!.content;
        return { calls: ['a', 'b'].map((id) => ({ id, name: 'inspect', arguments: {} })) };
      }),
      { approvalTimeoutMs: 30_000 },
    );
    try {
      const bundle = researchBundle();
      s.store.publish('owner', bundle);
      const first = await s.request(
        'POST',
        '/v1/compat/chat/completions',
        {
          model: bundle.agent.id,
          messages: [{ role: 'user', content: 'fixture' }],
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
      const prior = s.store.run(id).checkpoint;
      assert.equal(prior.marks?.length, 1);
      assert.equal(prior.modelInstructions, undefined);
      assert.ok(system.startsWith(baseModelInstructions(bundle.agent.instructions)));
      assert.ok(system.includes('Available skills'));
      const calls: { id: string }[] = first.json().choices[0].message.tool_calls;
      const replies = prior.pending!.map((c) => ({
        role: 'tool',
        tool_call_id: c.id,
        content: '',
      }));
      const available =
        LIMITS.contextBytes +
        extra -
        Buffer.byteLength(
          JSON.stringify([{ role: 'system', content: system }, ...prior.messages, ...replies]),
        );
      const split = Math.floor(available / 2);
      assert.ok(split > 0 && available - split < 1_048_574);
      let injected = false;
      if (mode === 'superseded' || mode === 'lost-ack') {
        let rejecting = false;
        const terminal = s.store.checkpointTerminal.bind(s.store);
        t.mock.method(s.store, 'checkpointTerminal', (...args: Parameters<typeof terminal>) => {
          rejecting = args[0].id === id && args[0].error?.code === 'context_limit';
          if (rejecting && mode === 'superseded' && !injected) {
            injected = true;
            s.store.db
              .prepare(
                "UPDATE runs SET payload=json_set(payload,'$.metadata.newer_fixture','retained') WHERE id=?",
              )
              .run(id);
          }
          return terminal(...args);
        });
        if (mode === 'lost-ack') {
          const exec = s.store.db.exec.bind(s.store.db);
          t.mock.method(s.store.db, 'exec', (sql: string) => {
            exec(sql);
            if (sql === 'COMMIT' && rejecting && !injected) {
              injected = true;
              throw Object.assign(new Error('fixture: lost terminal acknowledgement'), {
                code: 'ERR_SQLITE_ERROR',
                errcode: 10,
              });
            }
          });
        }
      }
      assert.ok(
        await s.kernel.resolveClientTools(
          s.auth.authenticate('Bearer ' + token),
          calls.map((c, i) => ({
            call_id: c.id,
            output: 'x'.repeat(i ? available - split : split),
          })),
        ),
      );
      await waitFor(() =>
        mode === 'superseded'
          ? s.store.terminalPublications.issue(id)?.boundary === 'model'
          : ['completed', 'failed'].includes(s.store.run(id).status),
      );
      const run = s.store.run(id);
      assert.deepEqual(
        s.store.steps(id).map((step) => step.status),
        ['completed', 'completed'],
      );
      assert.equal(run.checkpoint.messages.filter((m) => m.role === 'tool').length, 2);
      if (extra) {
        if (mode === 'superseded') {
          assert.ok(injected);
          assert.equal(run.status, 'in_progress');
          assert.equal(run.metadata.newer_fixture, 'retained');
        } else {
          assert.equal(run.error?.code, 'context_limit');
          if (mode === 'lost-ack') assert.ok(injected);
        }
        assert.equal(s.driver.calls, 1);
        assert.equal(run.usage?.total_tokens, 15);
        assert.deepEqual(run.checkpoint.marks, prior.marks);
      } else {
        assert.equal(run.status, 'completed');
        assert.equal(s.driver.calls, 2);
        assert.equal(run.checkpoint.marks?.length, 2);
        assert.equal(run.checkpoint.marks?.at(-1)?.status, 'completed');
      }
    } finally {
      await s.cleanup();
    }
  });
}

test('admission binds the exact UTF-8 wire bytes and stops before later fields when over budget', () => {
  const messages: ModelMessage[] = [
    { role: 'system', content: '\ud800\n' },
    { role: 'assistant', content: '\u6c34\u{1f680}', providerItems: [{ a: true, b: [null, '"'] }] },
  ];
  const wire = JSON.stringify(messages),
    bytes = Buffer.byteLength(wire);
  assert.deepEqual(modelContextWitness(messages, bytes), { bytes, digest: sha(wire) });
  assert.throws(() => modelContextWitness(messages, bytes - 1), {
    code: 'context_limit',
    status: 409,
  });
  let reads = 0;
  assert.throws(
    () =>
      modelContextWitness(
        [
          {
            role: 'user',
            content: 'x'.repeat(300),
            get providerItems() {
              reads++;
              return [];
            },
          },
        ],
        256,
      ),
    { code: 'context_limit', status: 409 },
  );
  assert.equal(reads, 0);
});

test('flat and richer messages retain native bytes at exact escaping boundaries without evaluating getters twice', () => {
  const rewrite = {
    role: 'user',
    content: 'x'.repeat(5000),
    toJSON(key: string) {
      return { at: key, content: 'ok' };
    },
  };
  for (const messages of [
    [],
    [{ role: 'tool', tool_call_id: 'a"b', content: '\n'.repeat(31) + '\ud800\u6c34\u{1f680}' }],
    [
      { role: 'assistant', content: '', tool_calls: [] },
      { role: 'tool', tool_call_id: 'n', content: 'normal' },
    ],
    [
      {
        role: 'user',
        content: 'x'.repeat(4095) + '\u{1f680}' + ('\u6c34'.repeat(4096) + '\udfff').repeat(5),
      },
    ],
    Array.from({ length: 34 }, (_, i) => ({ role: 'user', content: 'record ' + i })),
    [rewrite],
  ] as ModelMessage[][]) {
    const encoded = JSON.stringify(messages);
    const n = Buffer.byteLength(encoded);
    assert.deepEqual(modelContextWitness(messages, n), { bytes: n, digest: sha(encoded) });
    assert.throws(() => modelContextWitness(messages, n - 1), { code: 'context_limit' });
  }
  let reads = 0;
  const message: ModelMessage = {
    role: 'user',
    get content() {
      reads++;
      return 'once';
    },
  };
  const wire = '[{"role":"user","content":"once"}]';
  assert.deepEqual(modelContextWitness([message]), { bytes: wire.length, digest: sha(wire) });
  assert.equal(reads, 1);
});
