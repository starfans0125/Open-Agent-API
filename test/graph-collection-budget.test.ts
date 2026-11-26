import assert from 'node:assert/strict';
import test from 'node:test';
import { Fault } from '../src/core/util.js';
import { CollectionBudget } from '../src/lang/expression-budget.js';
import {
  executeGraph,
  parseGraph,
  projectGraphOutput,
  resolveReferences,
} from '../src/lang/graph.js';

const limit = 1_048_576;
const exceeds = { code: 'expression_budget_exceeded', message: /Graph collection/ };
const ref = (name: string) => ({ $ref: name });

test('ordinary projections stop repeated copies before cloning an over-budget value', () => {
  const first = Array<unknown>(250_000);
  const last = Array<unknown>(first.length);
  let reads = 0;
  Object.defineProperty(last, 0, { enumerable: true, get: () => ++reads });
  const projection = [
    { copies: Array.from({ length: 4 }, () => ref('first')) },
    { $ref: 'last', $default: [] },
  ];
  assert.throws(() => projectGraphOutput(projection, { first, last }), exceeds);
  assert.equal(reads, 0, 'the excess copy was not started');
});

test('ordinary reference, expression and template work share an exact, per-resolution boundary', () => {
  // The outer record costs three slots. The reference copies its array once,
  // sum scans its input once, and the template copies and renders its array.
  const tail = [2, 2, 2];
  const small = [0, 1];
  const xs = Array<unknown>(limit - 3 - tail.length - 2 * small.length);
  const bindings = { xs, tail, small };
  const projection = {
    copy: ref('xs'),
    sum: { $expr: 'sum(tail)' },
    text: { $template: '{{small}}' },
  };
  const accepted = projectGraphOutput(projection, bindings) as {
    copy: unknown[];
    sum: number;
    text: string;
  };
  assert.equal(accepted.copy.length, xs.length);
  assert.notEqual(accepted.copy, xs);
  assert.equal(accepted.sum, 2 * tail.length);
  assert.equal(accepted.text, '[0,1]');
  assert.throws(() => projectGraphOutput({ ...projection, extra: true }, bindings), exceeds);
  assert.equal(projectGraphOutput({ $expr: 'false && sum(xs)' }, bindings), false);
});

test('a budget failure is not a missing reference and never dispatches the affected tool', async () => {
  const calls: string[] = [];
  const input = { rows: Array<unknown>(limit) };
  const args = { rows: { $ref: '$input#/rows', $default: [] } };
  const run = (fail: boolean, fallback: boolean) =>
    executeGraph(
      parseGraph(
        {
          steps: [
            {
              id: 'step',
              tool: 'primary',
              arguments: fallback ? {} : args,
              fallback: { tool: 'alternate', arguments: args },
            },
          ],
        },
        new Set(['primary', 'alternate']),
        undefined,
        new Set(['$input']),
      ),
      1,
      new AbortController().signal,
      async (step) => {
        calls.push(step.tool);
        if (fail) throw new Fault('execution_failed', 'fixture error');
        return 'ok';
      },
      undefined,
      { $input: input },
    );
  await assert.rejects(run(false, false), exceeds);
  assert.deepEqual(calls, []);
  assert.deepEqual(await run(false, true), { step: 'ok' });
  await assert.rejects(run(true, true), exceeds);
  assert.deepEqual(calls, ['primary', 'primary']);
});

test('literal fields and selected defaults are charged before their values are copied', () => {
  let reads = 0;
  const fields = Object.defineProperty({}, 'field', { enumerable: true, get: () => ++reads });
  const scope = new Map<string, unknown>();
  for (const value of [fields, { $ref: 'absent', $default: fields }]) {
    assert.throws(() => resolveReferences(value, scope, new CollectionBudget(0, 'fixture')), {
      code: 'expression_budget_exceeded',
    });
  }
  assert.equal(reads, 0);
});

test('ordinary references and selected defaults preserve aliases within, but not between, copies', () => {
  const leaf = { n: 0 };
  const original = { a: leaf, b: leaf };
  const out = projectGraphOutput(
    [ref('value'), ref('value'), { $ref: 'missing', $default: original }],
    { value: original },
  ) as (typeof original)[];
  assert.equal(new Set([original, ...out]).size, 4);
  assert.equal(new Set([leaf, ...out.map((value) => value.a)]).size, 4);
  for (const value of out) assert.equal(value.a, value.b);
  out[0]!.a.n = 1;
  assert.deepEqual([original.a.n, ...out.map((value) => value.b.n)], [0, 1, 0, 0]);
});
