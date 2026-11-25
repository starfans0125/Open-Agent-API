import assert from 'node:assert/strict';
import test from 'node:test';
import { replayQueueFixture } from './replay-queue-fixture.js';

test('two keys cannot exhaust the replay queue before an independent caller can enter', async () => {
  const outcome = await replayQueueFixture();
  assert.deepEqual(outcome, {
    occupier_attempts: 128,
    occupier_waiters: 64,
    other_caller_admitted: true,
    pages_loaded: 1,
  });
});
