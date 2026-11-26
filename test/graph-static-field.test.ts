import assert from 'node:assert/strict';
import test from 'node:test';
import { canonical } from '../src/core/util.js';
import { invocationSchema } from '../src/gateway/protocol.js';
import {
  evaluateSafeExpr,
  parsePublishedGraph,
  validateSafeExpression,
} from '../src/lang/graph.js';
import { compileOaaLang, formatOaaLang } from '../src/lang/lang.js';
import { FixtureModel, principal, setup } from './helpers.js';

const source = `agent "agent/static-field" {
  model = "fixture" provider = "fixture"
  flow choose {
    params { rows: { title: string }[] pick: int(min=0) }
    step select = $transform(value = $(rows.values[position.index].title ?? "missing"))
    step rows = $transform(values = $input.rows)
    step position = $transform(index = $input.pick)
    output_schema { value: string }
    return $select
  }
}`;

test('postfix fields compose with computed indices without cloning intermediate objects', (t) => {
  const row = {
    title: 'beta',
    score: 3,
    enabled: false,
    label: '',
    count: 0,
    meta: { items: [{ title: 'nested' }] },
  };
  const rows = [{ title: 'alpha' }, row];
  const scope = new Map<string, unknown>([['input', { rows, pick: 1 }]]);
  const expression = (expr: string) => evaluateSafeExpr(expr, scope);
  assert.equal(expression('input.rows.1.title'), 'beta');
  assert.equal(expression('slice(input.rows, 1)[0].title'), 'beta');
  const original = structuredClone;
  t.mock.method(globalThis, 'structuredClone', (value: unknown) => {
    assert.notEqual(value, rows, 'do not copy the source array');
    assert.notEqual(value, row, 'do not copy the containing row');
    assert.notEqual(value, row.meta, 'do not copy the intermediate object');
    return original(value);
  });
  assert.equal(expression('input.rows[input.pick].title'), 'beta');
  assert.equal(expression('input.rows[input.pick].meta.items[0].title'), 'nested');
  assert.equal(expression('-input.rows[input.pick].score * 2'), -6);
  assert.equal(expression('(input.rows[input.pick]).enabled ?? true'), false);
  assert.equal(expression('input.rows[input.pick].label ?? "fallback"'), '');
  assert.equal(expression('input.rows[input.pick].count ?? 12'), 0);
  assert.equal(expression('input.rows[10].title ?? "missing"'), 'missing');
  const selected = expression('input.rows[input.pick].meta.items[0]') as { title: string };
  selected.title = 'detached';
  assert.equal(row.meta.items[0]!.title, 'nested');
});

test('postfix fields cannot read inherited values, getters, methods, or dynamic keys', () => {
  const row = Object.create({ inherited: 'not own' }) as object;
  Object.defineProperties(row, {
    ['__proto__']: { value: 'reserved' },
    constructor: { value: 'reserved' },
    prototype: { value: 'reserved' },
    computed: { get: () => assert.fail('a field accessor was invoked') },
    method: { value: () => assert.fail('an expression invoked a method') },
    title: { value: 'own' },
  });
  const scope = new Map<string, unknown>([['input', { rows: [row], key: 'title' }]]);
  const expression = (expr: string) => evaluateSafeExpr(expr, scope);
  for (const name of ['inherited', 'computed', 'method', 'constructor', '__proto__', 'prototype'])
    assert.equal(expression(`input.rows[0].${name}`), null);
  assert.equal(expression('input.rows[0][input.key]'), null);
  assert.equal(expression('(input.rows).length'), null);
  for (const expr of [
    'input.rows[0].title()',
    'input.rows[0].',
    'input.rows[0]' + '.title'.repeat(33),
  ])
    assert.throws(() => validateSafeExpression(expr), { code: 'invalid_expression' });
});

test('fixed fields round-trip without turning property names into dependencies', () => {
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
});

test('fixed-field selection compiles, publishes, and runs through the gateway', async () => {
  let pick = 1;
  const s = await setup(
    new FixtureModel((_definition, messages) => {
      const result = messages.find((message) => message.role === 'tool');
      return result
        ? { text: result.content }
        : {
            calls: [
              {
                id: 'fixture',
                name: 'choose',
                arguments: { rows: [{ title: 'alpha' }, { title: 'beta' }], pick },
              },
            ],
          };
    }),
  );
  try {
    assert.ok(
      (await s.request('GET', '/health')).json().features.includes('graph-static-field-v1'),
    );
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
        invocationSchema.parse({ agent: 'agent/static-field', input: 'offline fixture' }),
      );
      const final = await s.kernel.wait(run.id, false, AbortSignal.timeout(5000));
      assert.equal(final.status, 'completed', JSON.stringify(final.error));
      assert.deepEqual(JSON.parse(final.output.at(-1)!.text), { value: expected });
    }
  } finally {
    await s.cleanup();
  }
});
