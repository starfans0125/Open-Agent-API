import assert from 'node:assert/strict';
import test from 'node:test';
import { invocationSchema } from '../src/gateway/protocol.js';
import { canonical } from '../src/core/util.js';
import {
  evaluateSafeExpr,
  parsePublishedGraph,
  validateSafeExpression,
} from '../src/lang/graph.js';
import { compileOaaLang, formatOaaLang } from '../src/lang/lang.js';
import { FixtureModel, principal, setup } from './helpers.js';

const source = `agent "agent/array-index" {
  model = "fixture" provider = "fixture"
  flow choose {
    params { rows: string[] pick: int(min=0) }
    step select = $transform(value = $(rows.values[position.index] ?? "missing"))
    step rows = $transform(values = $input.rows)
    step position = $transform(index = $input.pick)
    output_schema { value: string }
    return $select
  }
}`;

test('subscripts bind before arithmetic and support computed, grouped and nested array values', () => {
  const scope = new Map<string, unknown>([['input', { rows: [0, false, '', null], pick: 1 }]]);
  const evalExpr = (value: string) => evaluateSafeExpr(value, scope);
  assert.equal(evalExpr('input.rows[input.pick] ?? 99'), false);
  assert.equal(evalExpr('input.rows[input.pick + 1] ?? 99'), '');
  assert.equal(evalExpr('input.rows[0] ?? 99'), 0);
  assert.equal(evalExpr('(([[2, 3], [5, 7]])[input.pick])[0]'), 5);
  assert.equal(evalExpr('-[2, 3][0] + 5 * [1, 2][1]'), 8);
  assert.equal(evalExpr('slice([9, 10, 11], 1)[input.pick]'), 11);
  for (const index of ['-1', '1.5', '9007199254740992', 'null', 'true', '"0"', '4'])
    assert.equal(evalExpr(`input.rows[${index}] ?? "missing"`), 'missing');
  for (const invalid of ['input.rows[]', 'input.rows[1', 'input.rows' + '[0]'.repeat(33)])
    assert.throws(() => validateSafeExpression(invalid), { code: 'invalid_expression' });
});

test('computed indices use own array values and copy only the selected result', (t) => {
  const inherited = Array(1);
  Object.setPrototypeOf(
    inherited,
    Object.assign(Object.create(Array.prototype), { 0: 'inherited' }),
  );
  const accessor = [0];
  Object.defineProperty(accessor, '0', { get: () => assert.fail('accessor ran') });
  const rows = [{ selected: true }, { other: true }];
  const scope = new Map<string, unknown>([
    ['inherited', inherited],
    ['accessor', accessor],
    ['object', { 0: 'object' }],
    ['rows', rows],
  ]);
  for (const name of ['inherited', 'accessor', 'object'])
    assert.equal(evaluateSafeExpr(`${name}[0]`, scope), null);
  assert.equal(evaluateSafeExpr('rows["length"]', scope), null);
  const original = structuredClone;
  t.mock.method(globalThis, 'structuredClone', (value: unknown) => {
    assert.notEqual(value, rows, 'the source array must not be cloned');
    return original(value);
  });
  const value = evaluateSafeExpr('rows[0]', scope) as { selected: boolean };
  assert.deepEqual(value, { selected: true });
  value.selected = false;
  assert.equal(rows[0]!.selected, true);
});

test('array expressions round-trip and retain dependencies from both the target and the index', () => {
  const compiled = compileOaaLang(source);
  const formatted = formatOaaLang(source);
  assert.equal(canonical(compileOaaLang(formatted)), canonical(compiled));
  assert.equal(formatOaaLang(formatted), formatted);
  const flow = compiled.agent.workflows![0]!;
  const steps = parsePublishedGraph({ steps: flow.steps, output: flow.output }, new Set());
  assert.deepEqual(
    new Set(steps.find((step) => step.id === 'select')!.depends_on),
    new Set(['rows', 'position']),
  );
  assert.throws(() => compileOaaLang(source.replace('position.index', 'absent.index')), /absent/);
});

test('array-index workflow compiles, publishes and executes through the gateway', async () => {
  let pick = 1;
  const s = await setup(
    new FixtureModel((_agent, messages) => {
      const result = messages.find((message) => message.role === 'tool');
      return result
        ? { text: result.content }
        : {
            calls: [
              { id: 'fixture', name: 'choose', arguments: { rows: ['alpha', 'beta'], pick } },
            ],
          };
    }),
  );
  try {
    const health = (await s.request('GET', '/health')).json();
    assert.ok(health.features.includes('graph-array-index-v1'));
    const compiled = await s.request('POST', '/v1/lang/compile', { source });
    assert.equal(compiled.json().valid, true, compiled.body);
    const published = await s.request('POST', '/v1/agents/publish-oaa', { source });
    assert.equal(published.statusCode, 200, published.body);
    for (const [index, expected] of [
      [1, 'beta'],
      [2, 'missing'],
    ] as const) {
      pick = index;
      const run = s.kernel.submit(
        principal,
        invocationSchema.parse({ agent: 'agent/array-index', input: 'offline fixture' }),
      );
      const done = await s.kernel.wait(run.id, false, AbortSignal.timeout(5000));
      assert.equal(done.status, 'completed', JSON.stringify(done.error));
      assert.deepEqual(JSON.parse(done.output.at(-1)!.text), { value: expected });
    }
  } finally {
    await s.cleanup();
  }
});
