import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as current from '../src/kernel/client-tools.js';

// Pass a previous compiled client-tools.js to compare both kernels without a model or gateway.
type Encoder = Pick<typeof current, 'toolMessageContent' | 'CallerOutput'>;
const versions: [string, Encoder][] = [];
if (process.argv[2])
  versions.push(['baseline', await import(pathToFileURL(path.resolve(process.argv[2])).href)]);
versions.push(['current', current]);
const record = { status: 'ok', files: ['first', 'second'], count: 2 };
const cases: [string, unknown, boolean, number][] = [
  ['published text', 'done', false, 25_000],
  ['caller text', 'done', true, 25_000],
  ['caller JSON text', JSON.stringify(record), true, 25_000],
  ['published record', record, false, 25_000],
  ['64 KiB record', { text: 'x'.repeat(65_536) }, false, 100],
  ['over limit', Array(12).fill('x'.repeat(262_144)), false, 10],
];
const rows: Record<string, string | number>[] = [];
for (const [name, value, caller, iterations] of cases) {
  const expected =
    name === 'over limit' ? 'payload_too_large' : caller ? String(value) : JSON.stringify(value);
  const runs = versions.map(([implementation, api]) => {
    const input = caller ? new api.CallerOutput(value) : value;
    return {
      implementation,
      times: [] as number[],
      run: () => {
        try {
          return api.toolMessageContent(input);
        } catch (e) {
          if ((e as { code?: string }).code !== 'payload_too_large') throw e;
          return 'payload_too_large';
        }
      },
    };
  });
  for (let round = 0; round < 11; round++) {
    for (const entry of round % 2 ? [...runs].reverse() : runs) {
      const start = process.hrtime.bigint();
      let result: string | undefined;
      for (let i = 0; i < iterations; i++) result = entry.run();
      const us = Number(process.hrtime.bigint() - start) / iterations / 1000;
      assert.equal(result, expected);
      if (round >= 2) entry.times.push(us);
    }
  }
  for (const { implementation, times } of runs)
    rows.push({ name, implementation, medianUs: +times.sort((a, b) => a - b)[4]!.toFixed(3) });
}
console.log(JSON.stringify({ node: process.version, batches: 9, rows }, null, 2));
