import assert from 'node:assert/strict';
import test from 'node:test';
import { replayPressureFixture } from './replay-pressure-fixture.js';

test('a fast reader completes under saturated gateway replay capacity and the stalled cursor can reconnect', async () => {
  const outcome = await replayPressureFixture();
  assert.equal(outcome.result, 'completed');
  assert.equal(outcome.dropped, 1);
});
