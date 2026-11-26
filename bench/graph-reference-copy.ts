import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveReferences } from '../src/lang/graph.js';

// After building, pass a previous compiled graph.js to compare both versions in one process.
const baseline = process.argv[2];
const versions: [string, typeof resolveReferences][] = [];
if (baseline)
  versions.push([
    'baseline',
    (await import(pathToFileURL(path.resolve(baseline)).href)).resolveReferences,
  ]);
versions.push(['current', resolveReferences]);
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const workloads: [string, unknown, number, boolean?][] = [
  ['scalar', 42, 40_000],
  ['dense-64', range(64), 10_000],
  ['dense-4096', range(4096), 450],
  ['dense-65536', range(65_536), 30],
  ['nested-4096', { items: range(4096) }, 350],
  ['mixed-4096', [...range(4095), { tag: 'last' }], 350],
  ['records-1024', range(1024).map((n) => ({ n })), 100],
  ['sparse-4096', Object.assign(Array(4096), { 99: 1 }), 500],
  ['template-512', range(512), 600, true],
];
const rows: Record<string, string | number>[] = [];
for (const [workload, value, iterations, template] of workloads) {
  const scope = new Map([['source', value]]);
  const args = { data: template ? { $template: '{{source}}' } : { $ref: 'source' } };
  const expected = { data: template ? JSON.stringify(value) : value };
  const samples = new Map(versions.map(([name]) => [name, [] as number[]]));
  for (let batch = 0; batch < 11; batch++) {
    for (const [name, resolve] of batch % 2 ? [...versions].reverse() : versions) {
      let result: unknown;
      const start = process.hrtime.bigint();
      for (let i = 0; i < iterations; i++) result = resolve(args, scope);
      const us = Number(process.hrtime.bigint() - start) / iterations / 1000;
      assert.deepEqual(result, expected);
      if (!template && value && typeof value === 'object')
        assert.notEqual((result as { data: unknown }).data, value);
      if (batch >= 2) samples.get(name)!.push(us);
    }
  }
  for (const [implementation, times] of samples) {
    times.sort((a, b) => a - b);
    rows.push({ workload, implementation, iterations, medianUs: +times[4]!.toFixed(3) });
  }
}
console.log(JSON.stringify({ node: process.version, batches: 9, rows }, null, 2));
