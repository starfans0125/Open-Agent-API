import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { JsonByteBudget, stringifyBounded } from '../src/core/bounded-json.js';
import { CallerOutput, toolMessageContent } from '../src/kernel/client-tools.js';

const limit = 1_048_576;
const exceeds = { code: 'payload_too_large', status: 413 };
const caller = (value: unknown) => toolMessageContent(new CallerOutput(value));

test('tool result encoding stops at an oversized member without reading later values', () => {
  for (const encode of [toolMessageContent, caller]) {
    let tailReads = 0;
    const tail = {
      get value() {
        tailReads++;
        return 1;
      },
    };
    for (const text of [
      'a'.repeat(limit),
      '\n'.repeat(limit / 2),
      '\u6c34'.repeat(Math.ceil(limit / 3)),
    ]) {
      assert.throws(() => encode([text, tail]), exceeds);
    }
    assert.equal(tailReads, 0);
  }
});

test('a parsed caller container cannot retry an over-limit result as raw text', () => {
  const text = '[' + Array(50_000).fill('1e20').join(',') + ']';
  assert.ok(Buffer.byteLength(text) < limit);
  assert.ok(Buffer.byteLength(JSON.stringify(JSON.parse(text))) > limit);
  assert.throws(() => caller(text), exceeds);
  assert.equal(caller('[' + ' '.repeat(limit) + '1e2]'), '[100]');
});

test('quoted UTF-8 bounds include keys, punctuation, escapes and unpaired surrogates', () => {
  const key = '\u6c34\u{1f680}"';
  const prefix = '\n\u0000\\\ud800';
  const room = limit - Buffer.byteLength(JSON.stringify({ [key]: [prefix] }));
  const fitting = { [key]: [prefix + 'x'.repeat(room)] };
  const text = JSON.stringify(fitting);
  assert.equal(Buffer.byteLength(text), limit);
  assert.equal(toolMessageContent(fitting), text);
  assert.equal(caller(text), text);
  fitting[key]![0] += '!';
  assert.throws(() => toolMessageContent(fitting), exceeds);
  assert.throws(() => caller(JSON.stringify(fitting)), exceeds);
  const raw = prefix + 'a'.repeat(limit - Buffer.byteLength(JSON.stringify(prefix)));
  assert.equal(caller(raw), raw);
  assert.throws(() => caller(raw + '!'), exceeds);
});

test('caller plain text and JSON scalars are not requoted; only parsed containers normalize', () => {
  for (const text of ['', 'plain\ntext', '{broken', ' null ', '"quoted"', ' 1e3', '\ufeff[ 0 ]'])
    assert.equal(caller(text), text);
  assert.equal(caller('\r\t { "k": [1e2, true, null] } '), '{"k":[100,true,null]}');
  assert.equal(caller(['one', 'two']), '["one","two"]');
  assert.equal(toolMessageContent('plain\ntext'), '"plain\\ntext"');
});

test('a short parsed input is not a size bound when an inherited toJSON supplies its contents', () => {
  const prior = Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON');
  let tailReads = 0;
  try {
    Object.defineProperty(Array.prototype, 'toJSON', {
      configurable: true,
      value(this: unknown[]) {
        return this[0] === 'fixture-hook'
          ? {
              head: 'x'.repeat(limit),
              get tail() {
                tailReads++;
                return true;
              },
            }
          : this;
      },
    });
    assert.throws(() => caller('["fixture-hook"]'), exceeds);
    assert.equal(tailReads, 0);
  } finally {
    if (prior) Object.defineProperty(Array.prototype, 'toJSON', prior);
    else Reflect.deleteProperty(Array.prototype, 'toJSON');
  }
});

test('tool output preserves native JSON hooks, omissions, aliases and encoding errors', () => {
  let hooks = 0,
    coercions = 0;
  const boxed = Object.assign(new Number(1), {
    [Symbol.toPrimitive]() {
      coercions++;
      return 27;
    },
  });
  const alias = { keep: true, omit: undefined };
  const value = {
    hook: {
      toJSON() {
        hooks++;
        return boxed;
      },
    },
    values: [alias, alias, , NaN, false, undefined, Symbol('omitted')],
    no: undefined,
  };
  const expected = JSON.stringify(value);
  hooks = coercions = 0;
  assert.equal(toolMessageContent(value), expected);
  assert.equal(hooks, 1);
  assert.equal(coercions, 1);
  assert.throws(() => toolMessageContent(1n), TypeError);
  assert.throws(() => toolMessageContent(undefined), { code: 'ERR_INVALID_ARG_TYPE' });
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  assert.throws(() => toolMessageContent(cyclic), TypeError);
});

test('native raw JSON is charged as emitted bytes, not as an empty wrapper', () => {
  const raw = (JSON as JSON & { rawJSON?: (text: string) => unknown }).rawJSON;
  assert.ok(raw);
  const exact = '"' + 'a'.repeat(limit - 4) + '"';
  assert.equal(toolMessageContent([raw(exact)]), '[' + exact + ']');
  assert.throws(() => toolMessageContent([raw('"' + 'a'.repeat(limit - 3) + '"')]), exceeds);
});

test('the shared encoder matches native JSON exactly at the byte boundary', () => {
  const boxed = runInNewContext(
    '({ n: new Number(7), s: new String("text"), b: new Boolean(false) })',
  );
  const plain = Object.assign(Object.create(String.prototype), { ok: true });
  const part = { empty: undefined, n: 1 };
  const samples: unknown[] = [
    boxed,
    plain,
    [part, part],
    { omitted: Symbol(), '': false },
    '\u{1f680}'.repeat(2101),
    'a'.repeat(4095) + '\u{1f680}' + '\udfff',
    { '\ud800': [0, null, , Infinity, 0.0000001, -0, '\u007f'] },
    new Date(0),
    Buffer.from([0, 255]),
  ];
  for (const value of samples) {
    const expected = JSON.stringify(value);
    const bytes = Buffer.byteLength(expected);
    const encode = (n: number) =>
      stringifyBounded(value, new JsonByteBudget(n, () => Error('byte cap')));
    assert.equal(encode(bytes), expected);
    assert.throws(() => encode(bytes - 1), /byte cap/);
  }
});
