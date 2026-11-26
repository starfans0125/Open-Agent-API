import assert from 'node:assert/strict';
import test from 'node:test';
import { CollectionBudget, ExpressionBudget } from '../src/lang/expression-budget.js';
import { resolveReferences } from '../src/lang/graph.js';

function copy(source: unknown[], slots = 1_048_576): unknown[] {
  return resolveReferences(
    { $ref: 'source' },
    new Map([['source', source]]),
    new CollectionBudget(slots, 'fixture budget'),
  ) as unknown[];
}

test('graph and expression array copies keep native cloning without allocating one descriptor per slot', (t) => {
  const source = Array.from<unknown>({ length: 64 }).fill(1);
  source.splice(8, 8, false, -0, NaN, 3n, '', null, undefined, 'text');
  const native = t.mock.method(globalThis, 'structuredClone');
  const describe = t.mock.method(Object, 'getOwnPropertyDescriptor');
  const a = copy(source, source.length);
  const b = new ExpressionBudget().copy(source) as unknown[];
  assert.notEqual(a, b);
  assert.notEqual(a, source);
  assert.deepEqual(a, source);
  assert.deepEqual(b, source);
  a[0] = 7;
  assert.equal(b[0], 1);
  assert.equal(source[0], 1);
  assert.equal(native.mock.calls.filter(({ arguments: args }) => args[0] === source).length, 2);
  if (typeof Reflect.get(Object.prototype, '__lookupGetter__') === 'function')
    assert.equal(describe.mock.calls.filter(({ arguments: args }) => args[0] === source).length, 0);
});

test('flat template arrays pay the exact second charge without a second walk', (t) => {
  const source = Array.from({ length: 64 }, (_, i) => i);
  const scope = new Map([['source', source]]);
  const template = { $template: '{{source}}' };
  const budget = new CollectionBudget(2 * source.length, 'template slots');
  const walk = t.mock.method(budget, 'visitShape');
  assert.equal(resolveReferences(template, scope, budget), JSON.stringify(source));
  if (typeof Reflect.get(Object.prototype, '__lookupGetter__') === 'function')
    assert.equal(walk.mock.callCount(), 1);
  assert.throws(
    () => resolveReferences(template, scope, new CollectionBudget(127, 'template slots')),
    {
      code: 'expression_budget_exceeded',
    },
  );
});

test('a template checks the cloned descendants when an indexed getter supplies an object', () => {
  let reads = 0;
  const source = Array(4).fill(1);
  Object.defineProperty(source, 2, {
    enumerable: true,
    get() {
      reads++;
      return { n: [2, 3] };
    },
  });
  const scope = new Map([['source', source]]);
  const render = (slots: number) =>
    resolveReferences(
      { $template: '{{source}}' },
      scope,
      new CollectionBudget(slots, 'template slots'),
    );
  assert.equal(render(11), '[1,1,{"n":[2,3]},1]');
  assert.throws(() => render(10), { code: 'expression_budget_exceeded' });
  assert.equal(reads, 2);
});

test('mixed arrays keep alias and cycle identity and charge each nested object once per copy', () => {
  const leaf = { n: 1 };
  const source: unknown[] = Array(32).fill(null);
  source[27] = leaf;
  source[28] = leaf;
  source[31] = source;
  const cloned = copy(source, 33);
  assert.equal(cloned[27], cloned[28]);
  assert.notEqual(cloned[27], leaf);
  assert.equal(cloned[31], cloned);
  assert.throws(() => copy(source, 32), { code: 'expression_budget_exceeded' });
});

test('copy preflight does not read accessors and native cloning reads them once in order', () => {
  const reads: number[] = [];
  const source: unknown[] = Array(64).fill(0);
  Object.defineProperty(source, 10, {
    enumerable: true,
    get() {
      reads.push(10);
      source[11] = 'changed';
      return 10;
    },
  });
  Object.defineProperty(source, 37, {
    enumerable: true,
    get() {
      reads.push(37);
      return 37;
    },
  });
  source[63] = { nested: true };
  assert.throws(() => copy(source, 64), { code: 'expression_budget_exceeded' });
  assert.deepEqual(reads, []);
  const cloned = copy(source, 65);
  assert.deepEqual(reads, [10, 37]);
  assert.equal(cloned[10], 10);
  assert.equal(cloned[11], 'changed');
  assert.equal(cloned[37], 37);
});

test('sparse, non-enumerable and named array properties retain native clone behavior', () => {
  const sparse: unknown[] = Array(64);
  sparse[9] = 'only';
  Object.defineProperty(sparse, 12, { value: { field: true } });
  Object.defineProperty(sparse, '__proto__', { enumerable: true, value: { tag: 'own' } });
  Object.defineProperty(sparse, '062', { enumerable: true, value: 'named' });
  assert.deepEqual(copy(sparse), structuredClone(sparse));
  assert.throws(() => copy(sparse, 64), { code: 'expression_budget_exceeded' });
  const noncloneable = Array(32).fill(1);
  noncloneable[31] = Symbol('not cloneable');
  assert.throws(() => copy(noncloneable), { name: 'DataCloneError' });
  assert.equal(new ExpressionBudget().copy(noncloneable), null);
  let proxyReads = 0;
  const proxy = new Proxy(Array(32).fill(1), {
    get(target, key, receiver) {
      if (key !== 'length') proxyReads++;
      return Reflect.get(target, key, receiver);
    },
  });
  assert.throws(() => copy(proxy), { name: 'DataCloneError' });
  assert.equal(proxyReads, 0);
});

test('a named field cannot disguise a hole or cause an inherited getter to be read', () => {
  const source = Array<unknown>(32).fill(0);
  delete source[7];
  Object.defineProperty(source, '007', { enumerable: true, value: 'named' });
  const proto = Object.create(Array.prototype);
  Object.defineProperty(proto, 7, { get: () => assert.fail('inherited getter ran') });
  Object.setPrototypeOf(source, proto);
  assert.equal(Object.keys(source).length, source.length);
  const cloned = copy(source, 32);
  assert.equal(Object.hasOwn(cloned, 7), false);
  assert.equal(Object.getOwnPropertyDescriptor(cloned, '007')?.value, 'named');
  assert.equal(Object.getPrototypeOf(cloned), Array.prototype);
});
