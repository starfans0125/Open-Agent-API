import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { estimateStart } from '../src/kernel/queue-estimate.js';

const { values } = parseArgs({
  options: {
    ahead: { type: 'string', default: '60000' },
    mode: { type: 'string', default: 'shared' },
    trials: { type: 'string', default: '3' },
  },
});
const count = Number(values.ahead);
const trials = Number(values.trials);
assert.ok(Number.isInteger(count) && count >= 1 && count <= 100_000);
assert.ok(Number.isInteger(trials) && trials >= 1 && trials <= 10);
assert.ok(values.mode === 'shared' || values.mode === 'distinct');
const gc = global.gc;
assert.ok(gc, 'Run with node --expose-gc');

const shared = Array.from({ length: 50 }, (_, i) => 500 + i * 25);
const ahead =
  values.mode === 'shared'
    ? Array.from({ length: count }, () => shared)
    : Array.from({ length: count }, (_, i) =>
        Array.from({ length: 50 }, (_, j) => 500 + (j * count + i) / 100),
      );
const active = Array.from({ length: 8 }, () => ({ sample: shared, elapsed: 400 }));
const samples = [];
for (let i = 0; i < trials; i++) {
  gc();
  const before = process.memoryUsage();
  const start = performance.now();
  const estimate = estimateStart({ slots: 8, ahead, active });
  const elapsedMs = performance.now() - start;
  const after = process.memoryUsage();
  assert.ok(estimate !== null && Number.isFinite(estimate));
  samples.push({
    estimate_ms: estimate,
    elapsed_ms: elapsedMs,
    heap_delta_bytes_at_return: after.heapUsed - before.heapUsed,
    array_buffer_delta_bytes_at_return: after.arrayBuffers - before.arrayBuffers,
  });
}
console.log(JSON.stringify({ ahead: count, mode: values.mode, samples }));
