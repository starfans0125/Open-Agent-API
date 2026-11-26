import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXPRESSION_COLLECTION_LIMIT,
  FOREACH_COLLECTION_LIMIT,
} from '../src/lang/expression-budget.js';
import { evaluateSafeExpr, executeGraph, parseGraph } from '../src/lang/graph.js';

const exceeds = { code: 'expression_budget_exceeded', message: /Foreach preflight/ };

function loop(where?: unknown, ids = ['visit']) {
  return parseGraph(
    {
      steps: ids.map((id) => ({
        id,
        tool: 'fixture',
        arguments: { index: { $ref: '$index' } },
        foreach: {
          $ref: '$input#/rows',
          as: 'row',
          max_items: 32,
          ...(where === undefined ? {} : { where }),
        },
      })),
    },
    new Set(['fixture']),
    undefined,
    new Set(['input', '$input']),
  );
}

const run = (steps: ReturnType<typeof loop>, input: Record<string, unknown>, called: string[]) =>
  executeGraph(
    steps,
    4,
    new AbortController().signal,
    async (step, args) => {
      called.push(step.id);
      return args.index;
    },
    undefined,
    { input, $input: input },
  );

test('foreach allows the exact shared boundary but exceeding it dispatches no item', async () => {
  const steps = loop({ $expr: 'sum(input.values) > 0' });
  const rows = [0, 1, 2, 3];
  const called: string[] = [];
  const within = (FOREACH_COLLECTION_LIMIT - 3 * rows.length) / rows.length;
  // Each item uses one snapshot slot and one slot each to resolve and size its argument object.
  assert.equal(within + 3, EXPRESSION_COLLECTION_LIMIT);
  const accepted = await run(steps, { rows, values: Array(within).fill(1) }, called);
  assert.deepEqual(accepted.visit, rows);
  assert.equal(called.length, 4);

  called.length = 0;
  const values = Array(within + 1).fill(1);
  assert.equal(evaluateSafeExpr('sum(input.values) > 0', new Map([['input', { values }]])), true);
  await assert.rejects(run(steps, { rows, values }, called), exceeds);
  assert.deepEqual(called, []);
});

test('foreach steps have independent totals and skipped expression branches do not spend them', async () => {
  const rows = Array.from({ length: 16 }, (_, i) => i % 2 === 0);
  const values = Array(40_000).fill(1);
  const called: string[] = [];
  const expected = rows.flatMap((keep, i) => (keep ? [i] : []));
  const graph = loop({ $expr: 'sum(input.values) > 0 && row' }, ['left', 'right']);
  const result = await run(graph, { rows, values }, called);
  assert.deepEqual(result, { left: expected, right: expected });
  assert.equal(called.length, expected.length * 2);

  called.length = 0;
  const skipped = await run(
    loop({ $expr: 'false && sum(input.values) > 0' }),
    { rows, values: Array(EXPRESSION_COLLECTION_LIMIT + 1) },
    called,
  );
  assert.deepEqual(skipped, { visit: [] });
  assert.deepEqual(called, []);
});

test('foreach accounts for predicate reference copies and template serialization', async () => {
  const rows = Array(24).fill(true);
  const called: string[] = [];
  // Each individual copy is under the expression limit; the whole loop is not.
  await assert.rejects(
    run(
      loop({ $ref: '$input#/values', $default: true }),
      { rows, values: Array(50_000).fill(1) },
      called,
    ),
    exceeds,
  );
  assert.deepEqual(called, [], 'a default does not swallow a budget error');
  // While the copies alone fit, turning them all into template text does not.
  await assert.rejects(
    run(loop({ $template: '{{$input#/values}}' }), { rows, values: Array(25_000).fill(1) }, called),
    exceeds,
  );
  assert.deepEqual(called, []);
});

test('foreach refuses an oversized input snapshot before copying it, even without a predicate', async () => {
  let accesses = 0;
  const values = Array<unknown>(FOREACH_COLLECTION_LIMIT);
  Object.defineProperty(values, 0, {
    enumerable: true,
    get: () => {
      accesses++;
      return 1;
    },
  });
  const called: string[] = [];
  await assert.rejects(run(loop(), { rows: [{ values }] }, called), exceeds);
  assert.equal(accesses, 0);
  assert.deepEqual(called, []);
});
