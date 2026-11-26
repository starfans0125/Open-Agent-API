import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PreparedArgumentsBudget,
  TextBudget,
  FOREACH_ARGUMENT_TEXT_BYTES,
} from '../src/lang/expression-budget.js';
import { executeGraph, parseGraph } from '../src/lang/graph.js';
import { renderBoundedTemplate } from '../src/lang/template-text.js';

const makeBudget = (bytes: number) => new TextBudget(bytes, 'fixture text budget');
const overBudget = { code: 'expression_budget_exceeded' };

test('bounded interpolation keeps the native JSON format and exact UTF-8 byte counts', () => {
  const shared = { text: 'a'.repeat(4095) + '\u{1F680}\uD800"\\\n\u0001' };
  const value = {
    missing: undefined,
    shared,
    array: [true, false, null, undefined, , shared, NaN, 12.2],
    time: new Date('2026-01-01T00:00:00Z'),
    boxed: Object('text'),
  };
  const render = (bytes: number) =>
    renderBoundedTemplate('prefix {{value}} suffix', () => value, makeBudget(bytes));
  const expected = `prefix ${JSON.stringify(value)} suffix`;
  const bytes = Buffer.byteLength(expected);
  assert.equal(render(bytes), expected);
  assert.throws(() => render(bytes - 1), overBudget);
});

test('bounded text joins split surrogates correctly, even across an empty interpolation', () => {
  const values = { head: '\uD83D', tail: '\uDE80', empty: '' };
  const render = (bytes: number) =>
    renderBoundedTemplate(
      '{{head}}{{empty}}{{tail}}',
      (key) => values[key as keyof typeof values],
      makeBudget(bytes),
    );
  assert.equal(render(4), '\u{1F680}');
  assert.throws(() => render(3), overBudget);
  assert.equal(
    renderBoundedTemplate('{{head}}x', () => values.head, makeBudget(4)),
    '\uD83Dx',
  );
  assert.throws(
    () => renderBoundedTemplate('{{head}}x', () => values.head, makeBudget(3)),
    overBudget,
  );
});

test('an oversized JSON expansion fails before serializing a later property', () => {
  let later = 0;
  const value = {
    text: 'fixture'.repeat(1000),
    get later() {
      return ++later;
    },
  };
  assert.throws(() => renderBoundedTemplate('{{value}}', () => value, makeBudget(40)), overBudget);
  assert.equal(later, 0);
});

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
            max_items: 3,
            ...(where === undefined ? {} : { where }),
          },
        },
      ],
    },
    new Set(['read']),
    undefined,
    new Set(['$input']),
  );

test('foreach uses the remaining loop allowance while composing argument templates', async (t) => {
  const block = '{{$input#/text}}';
  const input = { rows: [1, 2], text: 'a'.repeat(1024 * 1024) };
  const reserve = PreparedArgumentsBudget.prototype.reserve;
  let reservations = 0;
  let calls = 0;
  t.mock.method(
    PreparedArgumentsBudget.prototype,
    'reserve',
    function (this: PreparedArgumentsBudget, args: Record<string, unknown>) {
      reservations++;
      reserve.call(this, args);
    },
  );
  const run = (args: Record<string, unknown>) =>
    executeGraph(plan(args), 1, new AbortController().signal, async () => ++calls, undefined, {
      $input: input,
    });
  const exceeds = { code: 'expression_budget_exceeded', message: /argument template expansion/ };
  assert.equal(FOREACH_ARGUMENT_TEXT_BYTES, 24 * 1024 * 1024);

  await assert.rejects(run({ text: { $template: block.repeat(25) } }), exceeds);
  await assert.rejects(
    run({ a: { $template: block.repeat(13) }, b: { $template: block.repeat(13) } }),
    exceeds,
  );
  assert.equal(reservations, 0, 'the oversized argument never reaches the retained-size check');

  const accepted = await run({ text: { $template: block.repeat(11) } });
  assert.deepEqual(accepted, { visit: [1, 2] });
  assert.equal(reservations, 2, 'valid output is not charged twice');

  calls = reservations = 0;
  await assert.rejects(run({ text: { $template: block.repeat(13) } }), exceeds);
  assert.equal(reservations, 1, 'the second template uses the remaining loop allowance');
  assert.equal(calls, 0);
});

test('foreach predicate templates share an expansion budget before dispatch', async () => {
  const steps = plan({}, { $template: '{{$input#/text}}'.repeat(13) });
  let calls = 0;
  await assert.rejects(
    executeGraph(steps, 1, new AbortController().signal, async () => ++calls, undefined, {
      $input: { rows: [1, 2], text: 'a'.repeat(1024 * 1024) },
    }),
    { code: 'expression_budget_exceeded', message: /predicate template expansion/ },
  );
  assert.equal(calls, 0);
});
