import assert from 'node:assert/strict';
import type { ModelMessage } from '../src/core/contracts.js';
import { LIMITS } from '../src/core/limits.js';
import { sha } from '../src/core/util.js';
import { modelContextWitness } from '../src/kernel/model-context.js';

// Measures the two message checks only, not SQLite, queueing or model latency.
const system: ModelMessage = { role: 'system', content: 'Use the configured tools.' };
const samples: [string, ModelMessage[], number][] = [
  ['short', [system, { role: 'user', content: 'Summarize.' }], 5000],
  [
    '24 messages',
    Array.from({ length: 24 }, () => ({ role: 'user', content: 'data '.repeat(96) })),
    200,
  ],
  [
    '64 KiB text',
    [system, { role: 'tool', tool_call_id: 'one', content: 'x'.repeat(65_536) }],
    100,
  ],
  [
    'rich history',
    [
      system,
      {
        role: 'assistant',
        content: '',
        providerItems: [{ type: 'fixture', text: '\u6c34'.repeat(32_768) }],
      },
    ],
    50,
  ],
  [
    'over limit',
    [
      system,
      ...Array.from({ length: 12 }, () => ({
        role: 'user' as const,
        content: 'x'.repeat(262_144),
      })),
    ],
    12,
  ],
];
const afterEncoding = (messages: ModelMessage[], limit: number) => {
  const encoded = JSON.stringify(messages),
    bytes = Buffer.byteLength(encoded);
  if (bytes > limit) return undefined;
  return { bytes, digest: sha(encoded) };
};
const bounded = (messages: ModelMessage[], limit: number) => {
  try {
    return modelContextWitness(messages, limit);
  } catch (error) {
    if ((error as { code?: string }).code === 'context_limit') return undefined;
    throw error;
  }
};
const rows = [];
for (const [name, messages, count] of samples) {
  const expected = afterEncoding(messages, LIMITS.contextBytes)?.digest;
  const impl = [afterEncoding, bounded],
    times: number[][] = [[], []];
  for (let round = 0; round < 9; round++) {
    for (const i of round % 2 ? [1, 0] : [0, 1]) {
      const check = impl[i]!,
        start = process.hrtime.bigint();
      let last: string | undefined;
      for (let n = 0; n < count; n++) {
        const admitted = check(messages, LIMITS.contextBytes);
        last = admitted && check(messages, admitted.bytes)?.digest;
      }
      const us = Number(process.hrtime.bigint() - start) / 1000 / count;
      assert.equal(last, expected);
      if (round >= 2) times[i]!.push(us);
    }
  }
  const [nativeUs, boundedUs] = times.map((t) => +t.sort((a, b) => a - b)[3]!.toFixed(2));
  rows.push({ name, nativeUs, boundedUs });
}
console.log(JSON.stringify({ node: process.version, warmBatches: 7, rows }, null, 2));
