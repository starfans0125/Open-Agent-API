import assert from 'node:assert/strict';
import test from 'node:test';
import { chargeJson, JsonByteBudget, snapshotJsonBounded } from '../src/core/bounded-json.js';

const overflow = () => new RangeError('fixture byte limit');

test('the exact native pretty budget includes only emitted children and their indentation', () => {
  const shared = { empty: { skip: undefined }, list: [1, undefined, []] };
  const raw = (JSON as JSON & { rawJSON(text: string): unknown }).rawJSON;
  for (const value of [
    false,
    '',
    {},
    [],
    { missing: undefined },
    [null, , shared],
    {
      skip: undefined,
      second: shared,
      deep: [{ copy: shared }],
      unicode: 'cafe\u0301\u7b14\n"\ud800',
    },
    { boxed: new String('text'), number: raw('1e20'), date: new Date(0) },
  ]) {
    const expected = JSON.stringify(value, null, 2),
      size = Buffer.byteLength(expected);
    const budget = new JsonByteBudget(size, overflow);
    chargeJson(value, budget, 2);
    assert.equal(budget.remainingBytes, 0);
    assert.throws(() => chargeJson(value, new JsonByteBudget(size - 1, overflow), 2), RangeError);
  }
  let seen = 0;
  const dynamic = {
    toJSON() {
      seen++;
      return { one: [{ n: 1 }] };
    },
  };
  const dynamicBudget = new JsonByteBudget(
    Buffer.byteLength(JSON.stringify({ one: [{ n: 1 }] }, null, 2)),
    overflow,
  );
  chargeJson(dynamic, dynamicBudget, 2);
  assert.equal(dynamicBudget.remainingBytes, 0);
  assert.equal(seen, 1);
});

test('bounded snapshots match native JSON storage for plain, boxed and raw values, including the exact byte limit', () => {
  const raw = (JSON as JSON & { rawJSON: (value: string) => unknown }).rawJSON;
  const byName = Object.fromEntries([
    ['__proto__', { kept: true }],
    ['constructor', 'field'],
  ]);
  const inputs = [
    false,
    null,
    -0,
    undefined,
    Symbol(),
    new String('boxed'),
    Object(true),
    new Date(0),
    [1, , undefined, () => {}, Symbol(), Number.NaN, Infinity, Object(-0), byName],
    { ignored: undefined, text: 'x'.repeat(4095) + '\u{1f680}\ud800\n', when: new Date(0) },
    { toJSON: () => ({ nested: [{ n: raw('1e20') }, raw('1e999'), raw('-0'), raw('"wire"')] }) },
  ];
  for (const value of inputs) {
    const source = JSON.stringify(value);
    if (source === undefined) {
      assert.equal(snapshotJsonBounded(value, 0, overflow), undefined);
      continue;
    }
    const stored = JSON.stringify(JSON.parse(source));
    const limit = Math.max(Buffer.byteLength(source), Buffer.byteLength(stored));
    assert.deepEqual(snapshotJsonBounded(value, limit, overflow), JSON.parse(stored));
    assert.throws(() => snapshotJsonBounded(value, limit - 1, overflow), RangeError);
  }
});

test('each occurrence gets its own detached container, including values supplied by toJSON', () => {
  const common = { nested: { text: 'original' } };
  let reads = 0;
  const values = [
    {
      toJSON() {
        reads++;
        return common;
      },
    },
    common,
  ];
  const snapshot = snapshotJsonBounded(values, 1024, overflow) as (typeof common)[];
  assert.equal(reads, 1);
  snapshot[0]!.nested.text = 'edited';
  assert.equal(snapshot[1]!.nested.text, 'original');
  assert.equal(common.nested.text, 'original');
});
