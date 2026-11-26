import assert from 'node:assert/strict';
import test from 'node:test';
import { Fault } from '../src/core/util.js';
import {
  EXPRESSION_COLLECTION_LIMIT,
  FOREACH_ARGUMENT_TEXT_BYTES,
  PreparedArgumentsBudget,
} from '../src/lang/expression-budget.js';
import { executeGraph, parseGraph } from '../src/lang/graph.js';
import type { GraphStep } from '../src/lang/graph-schema.js';

const plan = (arguments_: Record<string, unknown>, where?: unknown, retry = false) =>
  parseGraph(
    {
      steps: [
        {
          id: 'visit',
          tool: 'fixture',
          arguments: arguments_,
          foreach: {
            $ref: '$input#/rows',
            as: 'row',
            max_items: 8,
            ...(where === undefined ? {} : { where }),
          },
          fallback: { value: { $ref: '$item#/unused_fallback' } },
          ...(retry ? { retry: { attempts: 1 } } : {}),
        },
      ],
    },
    new Set(['fixture']),
    new Map([['fixture', 'read']]),
    new Set(['input', '$input']),
  );

function run(
  steps: GraphStep[],
  input: Record<string, unknown>,
  execute: Parameters<typeof executeGraph>[3],
  signal = new AbortController().signal,
) {
  return executeGraph(steps, 1, signal, execute, undefined, { input, $input: input });
}

test('an invalid reference in a later selected foreach argument prevents any item dispatch', async () => {
  const args = { value: { $ref: '$item#/value' } };
  const input = { rows: [{ value: 'first', keep: true }, { keep: true }] };
  for (const where of [undefined, { $expr: 'row.keep' }]) {
    let calls = 0;
    await assert.rejects(
      run(plan(args, where), input, async () => ++calls),
      { code: 'invalid_reference' },
    );
    assert.equal(calls, 0);
  }
});

test('foreach resolves selected arguments once and reuses them for dispatch and retry', async () => {
  const input = {
    label: 'prepared',
    rows: [{ keep: true, value: 'first' }, { keep: false }, { keep: true, value: 'third' }],
  };
  const steps = plan(
    { value: { $ref: '$item#/value' }, label: { $ref: '$input#/label' } },
    { $expr: 'row.keep' },
    true,
  );
  const calls: Array<[string, Record<string, unknown>]> = [];
  const result = await run(steps, input, async (step, args) => {
    calls.push([step.id, args]);
    if (calls.length === 1) {
      input.label = 'changed after dispatch';
      throw new Fault('execution_failed', 'fixture retry', 500);
    }
    return args.value;
  });
  assert.deepEqual(calls, [
    ['visit_0', { value: 'first', label: 'prepared' }],
    ['visit_0', { value: 'first', label: 'prepared' }],
    ['visit_2', { value: 'third', label: 'prepared' }],
  ]);
  assert.equal(calls[0]![1], calls[1]![1]);
  assert.deepEqual(result, { visit: ['first', 'third'] });
});

test('a selected item whose argument expression yields a non-object fails before any tool', async () => {
  const steps = plan({ $expr: 'row.args' });
  let calls = 0;
  await assert.rejects(
    run(steps, { rows: [{ args: {} }, { args: [1] }] }, async () => ++calls),
    { code: 'invalid_tool_arguments' },
  );
  assert.equal(calls, 0);
});

test('selected arguments share the collection allowance and the retained UTF-8 text cap', async () => {
  const rows = [0, 1, 2, 3];
  let calls = 0;
  const execute = async () => ++calls;
  const values = Array(EXPRESSION_COLLECTION_LIMIT).fill(1);
  await assert.rejects(
    run(plan({ value: { $expr: 'sum(input.values)' } }), { rows, values }, execute),
    {
      code: 'expression_budget_exceeded',
      message: /collection work budget/,
    },
  );
  // Four values fit the raw byte limit exactly; the retained property names also count.
  const text = '字'.repeat(FOREACH_ARGUMENT_TEXT_BYTES / 12);
  assert.equal(4 * Buffer.byteLength(text), FOREACH_ARGUMENT_TEXT_BYTES);
  await assert.rejects(run(plan({ value: { $ref: '$input#/text' } }), { rows, text }, execute), {
    code: 'expression_budget_exceeded',
    message: /argument text/,
  });
  assert.equal(calls, 0);
});

test('the final preflight checkpoint admits no item after cancellation', async (t) => {
  let now = 0;
  let calls = 0;
  const controller = new AbortController();
  t.mock.method(performance, 'now', () => now);
  const reserve = PreparedArgumentsBudget.prototype.reserve;
  t.mock.method(
    PreparedArgumentsBudget.prototype,
    'reserve',
    function (this: PreparedArgumentsBudget, args: Record<string, unknown>) {
      reserve.call(this, args);
      now = 8;
      setImmediate(() => controller.abort());
    },
  );
  await assert.rejects(
    run(plan({ value: { $ref: '$item' } }), { rows: [1] }, async () => ++calls, controller.signal),
    { code: 'cancelled' },
  );
  assert.equal(calls, 0);
});
