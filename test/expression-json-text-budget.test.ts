import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXPRESSION_JSON_TEXT_BYTES,
  PreparedArgumentsBudget,
  TextBudget,
} from '../src/lang/expression-budget.js';
import {
  evaluateSafeExpr,
  executeGraph,
  parseGraph,
  resolveReferences,
} from '../src/lang/graph.js';

const overBudget = { code: 'expression_budget_exceeded' };
const scope = (input: unknown) =>
  new Map([
    ['input', input],
    ['$input', input],
  ]);
const plan = (args: Record<string, unknown>, where?: unknown) =>
  parseGraph(
    {
      steps: [
        {
          id: 'visit',
          tool: 'read',
          arguments: args,
          foreach: {
            $ref: '$input#/rows',
            as: 'row',
            max_items: 2,
            ...(where === undefined ? {} : { where }),
          },
        },
      ],
    },
    new Set(['read']),
    undefined,
    new Set(['input', '$input']),
  );
const repeatedJson = (parts: number) =>
  'json([' + Array(parts).fill('input.text').join(', ') + '])';

test('json expressions keep native output and respect exact UTF-8 byte boundaries', () => {
  const value = {
    title: '\u6C49\u{1F680}\\\n\u0000',
    missing: undefined,
    items: [0, null, false, ''],
  };
  const expected = JSON.stringify(value);
  const bytes = Buffer.byteLength(expected);
  const evaluate = (limit: number) =>
    evaluateSafeExpr(
      'json(input.value)',
      scope({ value }),
      undefined,
      new TextBudget(limit, 'fixture budget'),
    );
  assert.equal(evaluate(bytes), expected);
  assert.throws(() => evaluate(bytes - 1), overBudget);
  assert.equal(evaluateSafeExpr('json(input.missing)', scope({})), 'null');
  assert.equal(evaluateSafeExpr('json(true)', scope({})), 'true');
});

test('the expansion allowance is shared between templates and multiple json expressions', () => {
  const args = {
    head: { $template: '{{$input#/head}}' },
    nested: [{ $expr: 'json(input.value)' }, { $expr: 'json(0)' }],
  };
  const input = scope({ head: 'abc', value: null });
  const resolve = (bytes: number) =>
    resolveReferences(args, input, undefined, new TextBudget(bytes, 'fixture budget'));
  assert.deepEqual(resolve(8), { head: 'abc', nested: ['null', '0'] });
  assert.throws(() => resolve(7), overBudget);
  const evaluate = (expr: string) =>
    evaluateSafeExpr(
      expr,
      scope({ text: 'large' }),
      undefined,
      new TextBudget(1, 'fixture budget'),
    );
  assert.equal(evaluate('json(0) ?? json(input.text)'), '0');
  assert.throws(() => evaluate('json(input.text) ?? "fallback"'), overBudget);
});

test('large standalone JSON and foreach JSON arguments fail during serialization', async (t) => {
  const input = { rows: [1], text: 'a'.repeat(1024 * 1024) };
  const expression = repeatedJson(25);
  assert.equal(EXPRESSION_JSON_TEXT_BYTES, 24 * 1024 * 1024);
  assert.throws(() => evaluateSafeExpr(expression, scope(input)), {
    code: 'expression_budget_exceeded',
    message: /Expression JSON output/,
  });
  let reservations = 0;
  let calls = 0;
  const reserve = PreparedArgumentsBudget.prototype.reserve;
  t.mock.method(
    PreparedArgumentsBudget.prototype,
    'reserve',
    function (this: PreparedArgumentsBudget, value: Record<string, unknown>) {
      reservations++;
      reserve.call(this, value);
    },
  );
  await assert.rejects(
    executeGraph(
      plan({ text: { $expr: expression } }),
      1,
      new AbortController().signal,
      async () => ++calls,
      undefined,
      { input, $input: input },
    ),
    {
      code: 'expression_budget_exceeded',
      message: /argument text expansion/,
    },
  );
  assert.equal(reservations, 0);
  assert.equal(calls, 0);
});

test('foreach predicates share the json serialization allowance before dispatch', async () => {
  const input = { rows: [1, 2], text: 'a'.repeat(1024 * 1024) };
  let calls = 0;
  await assert.rejects(
    executeGraph(
      plan({}, { $expr: repeatedJson(13) }),
      1,
      new AbortController().signal,
      async () => ++calls,
      undefined,
      { input, $input: input },
    ),
    {
      code: 'expression_budget_exceeded',
      message: /predicate text expansion/,
    },
  );
  assert.equal(calls, 0);
});
