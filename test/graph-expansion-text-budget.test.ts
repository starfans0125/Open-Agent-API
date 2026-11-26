import assert from 'node:assert/strict';
import test from 'node:test';
import { Fault } from '../src/core/util.js';
import { GRAPH_EXPANSION_TEXT_BYTES } from '../src/lang/expression-budget.js';
import {
  executeGraph,
  parseGraph,
  projectGraphOutput,
  resolveReferences,
} from '../src/lang/graph.js';

const exceeds = { code: 'expression_budget_exceeded', message: /Graph text expansion/ };
const signal = () => new AbortController().signal;
const fragment = '{{$input#/text}}';
const input = () => ({ text: 'a'.repeat(1024 * 1024) });
const bindings = new Set(['$input', 'input']);
const json = (count: number) => ({
  $expr: 'json([' + Array(count).fill('input.text').join(', ') + '])',
});

test('ordinary step arguments and output projections reject oversized template expansion', async () => {
  const text = { $template: fragment.repeat(25) };
  const steps = parseGraph(
    { steps: [{ id: 'read', tool: 'fixture', arguments: { text } }] },
    new Set(['fixture']),
    undefined,
    bindings,
  );
  const data = input();
  let dispatches = 0;
  assert.equal(GRAPH_EXPANSION_TEXT_BYTES, 24 * 1024 * 1024);
  await assert.rejects(
    executeGraph(steps, 1, signal(), async () => ++dispatches, undefined, { $input: data }),
    exceeds,
  );
  assert.equal(dispatches, 0);
  assert.throws(() => projectGraphOutput(text, {}, { $input: data }), exceeds);
});

test('ordinary reference resolution shares one allowance across nested templates and json expressions', () => {
  const data = input();
  const scope = new Map([
    ['$input', data],
    ['input', data],
  ]);
  const projection = (count: number) => ({
    entries: [{ $template: fragment.repeat(12) }, { encoded: json(count) }],
  });
  const ok = resolveReferences(projection(11), scope) as { entries: [string, { encoded: string }] };
  assert.equal(ok.entries[0].length, 12 * 1024 * 1024);
  assert.equal(ok.entries[1].encoded.length, 11 * (1024 * 1024 + 3) + 1);
  assert.throws(() => resolveReferences(projection(13), scope), exceeds);
  assert.equal(
    resolveReferences(
      { $template: 'fresh {{input#/small}}' },
      new Map([['input', { small: 'budget' }]]),
    ),
    'fresh budget',
  );
});

test('ordinary projection preserves null, Unicode, escaped JSON, and unrecognized template text', () => {
  const record = { title: '\u6C49\u{1F680}"\\\n', count: 0 };
  const resolved = projectGraphOutput(
    {
      summary: { $template: 'data={{result#/record}} empty={{result#/empty}} {{not a ref}}' },
      literal: [{ $ref: 'result#/record' }, { $expr: 'json(result.record)' }],
    },
    { result: { record, empty: null } },
  );
  assert.deepEqual(resolved, {
    summary: `data=${JSON.stringify(record)} empty= {{not a ref}}`,
    literal: [record, JSON.stringify(record)],
  });
});

test('fallback templates stay lazy and a selected oversized fallback is not dispatched', async () => {
  const steps = parseGraph(
    {
      steps: [
        {
          id: 'read',
          tool: 'primary',
          arguments: {},
          fallback: { tool: 'fallback', arguments: { text: { $template: fragment.repeat(25) } } },
        },
      ],
    },
    new Set(['primary', 'fallback']),
    undefined,
    bindings,
  );
  const data = { $input: input() };
  const calls: string[] = [];
  assert.deepEqual(
    await executeGraph(
      steps,
      1,
      signal(),
      async (step) => {
        calls.push(step.tool);
        return 'done';
      },
      undefined,
      data,
    ),
    { read: 'done' },
  );
  assert.deepEqual(calls, ['primary']);
  calls.length = 0;
  await assert.rejects(
    executeGraph(
      steps,
      1,
      signal(),
      async (step) => {
        calls.push(step.tool);
        throw new Fault('execution_failed', 'fixture primary error');
      },
      undefined,
      data,
    ),
    exceeds,
  );
  assert.deepEqual(calls, ['primary']);
});
