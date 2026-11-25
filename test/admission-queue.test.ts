import assert from 'node:assert/strict';
import test from 'node:test';
import { AdmissionQueue } from '../src/kernel/admission-queue.js';

test('the indexed queue keeps insertion order, promotes only present IDs and can reopen when empty', () => {
  const queue = new AdmissionQueue();
  queue.append('a');
  queue.append('b');
  queue.append('c');
  queue.append('b');
  queue.prioritize('missing');
  queue.prioritize('c');
  assert.deepEqual([...queue], ['c', 'a', 'b']);
  queue.remove('a');
  queue.remove('missing');
  assert.equal(queue.take(), 'c');
  assert.equal(queue.take(), 'b');
  assert.equal(queue.take(), undefined);
  assert.equal(queue.size, 0);
  queue.append('a');
  queue.append('c');
  queue.remove('c');
  queue.append('b');
  assert.deepEqual([...queue], ['a', 'b']);
});

test('admission queue operations match the array model under mixed scheduling actions', () => {
  const queue = new AdmissionQueue();
  const reference: string[] = [];
  let seed = 0x71b2;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  for (let i = 0; i < 4000; i++) {
    const id = 'run-' + random(64);
    const index = reference.indexOf(id);
    switch (random(6)) {
      case 0:
      case 1:
      case 2:
        queue.append(id);
        if (index === -1) reference.push(id);
        break;
      case 3:
        queue.remove(id);
        if (index !== -1) reference.splice(index, 1);
        break;
      case 4:
        queue.prioritize(id);
        if (index > 0) reference.unshift(...reference.splice(index, 1));
        break;
      default:
        assert.equal(queue.take(), reference.shift());
    }
    assert.equal(queue.size, reference.length);
    assert.equal(queue.has(id), reference.includes(id));
    assert.deepEqual([...queue], reference);
  }
});
