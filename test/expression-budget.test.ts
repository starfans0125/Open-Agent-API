import assert from 'node:assert/strict';
import test from 'node:test';
import { EXPRESSION_COLLECTION_LIMIT as LIMIT } from '../src/lang/expression-budget.js';
import { evaluateSafeExpr, executeGraph, parseGraph } from '../src/lang/graph.js';

const overBudget = { code: 'expression_budget_exceeded' };
const evaluate = (expr: string, input: Record<string, unknown>) =>
  evaluateSafeExpr(expr, new Map([['input', input]]));

test('large array scans and copies refuse work before accessing an element', () => {
  let accesses = 0;
  const values = Array<unknown>(LIMIT + 1);
  Object.defineProperty(values, 0, {
    enumerable: true,
    get: () => {
      accesses++;
      return 1;
    },
  });
  values[LIMIT] = 'last';
  for (const expression of [
    'sum(input.values)',
    'avg(input.values)',
    'unique(input.values)',
    'compact(input.values)',
    'pluck(input.values, "label")',
    'includes(input.values, 1)',
    '1 in input.values',
    'join(input.values)',
    'slice(input.values, 0)',
    'json(input.values)',
    'input.values ?? []',
    'sum(input.values) ?? 5',
    'sum(true ? input.values : [])',
    'sum(input.values ?? [])',
  ])
    assert.throws(() => evaluate(expression, { values }), overBudget, expression);
  assert.equal(evaluate('len(input.values)', { values }), LIMIT + 1);
  assert.deepEqual(evaluate('slice(input.values, -1)', { values }), ['last']);
  assert.equal(evaluate('input.values[input.pick]', { values, pick: LIMIT }), 'last');
  assert.equal(evaluate('3 ?? sum(input.values)', { values }), 3);
  assert.equal(accesses, 0);
});

test('the collection budget is shared by the operations in one expression', () => {
  const values = Array<number>(LIMIT / 2).fill(1);
  assert.equal(evaluate('sum(input.values) + avg(input.values)', { values }), values.length + 1);
  assert.throws(
    () => evaluate('sum(input.values) + avg(input.values) + sum([1])', { values }),
    overBudget,
  );
  const normal = Array<number>(20_000).fill(2);
  assert.equal(evaluate('sum(input.values) + avg(input.values)', { values: normal }), 40_002);
  assert.equal(evaluate('sum([[7], 3])', {}), 10);
  assert.throws(() => evaluate('sum(input.values)', { values: [Array(LIMIT)] }), overBudget);
});

test('read-only array operations detach their outputs and retain JSON collection behavior', () => {
  const first = { title: 'first' };
  const values = [first, { title: 'second' }];
  const subset = evaluate('slice(input.values, -1.5)', { values }) as typeof values;
  assert.deepEqual(subset, [{ title: 'second' }]);
  subset[0]!.title = 'local only';
  assert.equal(values[1]!.title, 'second');
  assert.deepEqual(evaluate('pluck(input.values, "title")', { values }), ['first', 'second']);
  assert.deepEqual(evaluate('compact([false, "", null, 0, "kept"])', {}), [0, 'kept']);
  assert.deepEqual(evaluate('unique([1, 1, 2, 2])', {}), [1, 2]);
  assert.equal(evaluate('includes(input.values, input.first)', { values, first }), false);
  assert.equal(evaluate('input.first in input.values', { values, first }), false);
  assert.equal(
    evaluate('includes(input.values, input.needle)', { values: [NaN], needle: NaN }),
    true,
  );
});

test('join stops at its string limit without converting later items', () => {
  let later = 0;
  const values: unknown[] = ['x'.repeat(65_536), '!'];
  Object.defineProperty(values, 2, {
    get: () => {
      later++;
      return 'unused';
    },
  });
  assert.throws(() => evaluate('join(input.values, "")', { values }), /Joined string exceeds/);
  assert.equal(later, 0);
  assert.equal(evaluate('join([null, "", "kept"], ".")', {}), '..kept');
  const parts = evaluate('split(input.text, ",")', { text: 'a,'.repeat(400) }) as unknown[];
  assert.equal(parts.length, 256);
  assert.ok(parts.every((part) => part === 'a'));
});

test('an over-budget collection predicate fails preflight without calling any item handler', async () => {
  const steps = parseGraph(
    {
      steps: [
        {
          id: 'visit',
          tool: 'fixture',
          arguments: {},
          foreach: {
            $ref: '$input#/rows',
            as: 'row',
            max_items: 2,
            where: { $expr: 'sum(row.values) > 0' },
          },
        },
      ],
    },
    new Set(['fixture']),
    undefined,
    new Set(['$input']),
  );
  let calls = 0;
  const input = { rows: [{ values: [1] }, { values: Array(LIMIT + 1).fill(1) }] };
  await assert.rejects(
    executeGraph(steps, 2, new AbortController().signal, async () => ++calls, undefined, {
      $input: input,
    }),
    overBudget,
  );
  assert.equal(calls, 0);
});
