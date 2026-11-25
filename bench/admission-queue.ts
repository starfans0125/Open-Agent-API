import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import type { NodeHub } from '../src/fabric/network.js';
import { Admission } from '../src/kernel/admission.js';
import type { Store } from '../src/store/store.js';

const { values } = parseArgs({
  options: {
    queued: { type: 'string', default: '48000' },
    trials: { type: 'string', default: '3' },
  },
});
const queued = Number(values.queued);
const trials = Number(values.trials);
assert.ok(Number.isInteger(queued) && queued >= 1 && queued <= 100_000);
assert.ok(Number.isInteger(trials) && trials >= 1 && trials <= 10);

async function trial() {
  const ids = Array.from({ length: queued }, (_, i) => 'queued-fixture-' + i);
  let dispatched = 0;
  const lane = new Admission({
    store: {
      actionWrites: new Set(),
      queuedRun: (id: string) => ({
        id,
        owner: 'fixture',
        agentId: 'agent/fixture',
        digest: 'fixture',
      }),
      bundle: () => ({ digest: 'fixture', agent: { id: 'agent/fixture' } }),
    } as unknown as Store,
    hub: {} as NodeHub,
    limits: { maxActiveRuns: 64, approvalTimeoutMs: 1000 },
    closing: () => false,
    releaseRun: () => {},
    execute: async (run) => {
      assert.equal(run.id, ids[dispatched++]);
    },
  });
  const start = performance.now();
  for (const id of ids) lane.enqueue(id);
  lane.enqueue(ids.at(-1)!);
  const enqueueMs = performance.now() - start;
  assert.deepEqual([...lane.queue], ids);

  const drainStart = performance.now();
  lane.pump();
  await nextTurn();
  const drainMs = performance.now() - drainStart;
  assert.equal(dispatched, queued);
  assert.equal(lane.tasks.size, 0);
  assert.equal(lane.active, 0);
  assert.equal(lane.slotBreaches, 0);
  return { enqueue_ms: enqueueMs, drain_ms: drainMs, dispatched };
}

const samples = [];
for (let i = 0; i < trials; i++) samples.push(await trial());
console.log(JSON.stringify({ queued, samples }));
