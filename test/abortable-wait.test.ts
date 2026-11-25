import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { AbortableWait } from '../src/core/abortable-wait.js';

test('aborting one waiter leaves the shared outcome and another waiter intact', async () => {
  const source = Promise.withResolvers<string>();
  const watch = new AbortableWait(source.promise);
  const stopped = new AbortController();
  const active = new AbortController();
  const cancelled = assert.rejects(watch.wait(stopped.signal), { code: 'cancelled' });
  const waiting = watch.wait(active.signal);
  stopped.abort();
  await cancelled;
  assert.equal(getEventListeners(stopped.signal, 'abort').length, 0);
  assert.equal(getEventListeners(active.signal, 'abort').length, 1);
  source.resolve('verified');
  assert.equal(await waiting, 'verified');
  assert.equal(await source.promise, 'verified');
  assert.equal(getEventListeners(active.signal, 'abort').length, 0);
  await assert.rejects(watch.wait(stopped.signal), { code: 'cancelled' });
});

test('a failed producer rejects existing and later observers without keeping abort listeners', async () => {
  const source = Promise.withResolvers<never>();
  const watch = new AbortableWait(source.promise);
  const signal = new AbortController().signal;
  const failure = new Error('fixture read failed');
  const rejected = assert.rejects(watch.wait(signal), (error: unknown) => error === failure);
  source.reject(failure);
  await rejected;
  await assert.rejects(watch.wait(signal), (error: unknown) => error === failure);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});
