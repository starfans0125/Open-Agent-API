import assert from 'node:assert/strict';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { AcpPeer } from '../src/engines/acp.js';
import { receiver } from '../test/fixtures/acp-peer-streams.js';

const { values } = parseArgs({
  options: { retention: { type: 'boolean' }, peer: { type: 'string' } },
});
const Peer: typeof AcpPeer | undefined = values.peer
  ? (await import(pathToFileURL(path.resolve(values.peer)).href)).AcpPeer
  : undefined;

// No child startup, provider, persistence, or OS pipe scheduling is measured.
function latency(): void {
  const line = Buffer.from(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { text: 'ACP \u6d41\ud83d\ude42' },
    }) + '\n',
  );
  const coalesced = Buffer.concat(Array.from({ length: 64 }, () => line));
  const fragmented = Array.from({ length: Math.ceil(line.length / 17) }, (_, i) =>
    line.subarray(i * 17, (i + 1) * 17),
  );
  const large = Buffer.from(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { text: 'x'.repeat(1024 * 1024) },
    }) + '\n',
  );
  const largeReads = Array.from({ length: Math.ceil(large.length / 65_536) }, (_, i) =>
    Buffer.from(large.subarray(i * 65_536, (i + 1) * 65_536)),
  );
  const frames = 16_384;
  for (const [mode, chunks, turns, expected] of [
    ['coalesced', [coalesced], frames / 64, frames],
    ['fragmented', fragmented, frames, frames],
    ['large-fragmented', largeReads, 16, 16],
  ] as const) {
    let seen = 0;
    const { stdout, peer } = receiver(() => seen++, Peer);
    const times: number[] = [];
    for (let sample = -6; sample < 24; sample++) {
      seen = 0;
      const start = performance.now();
      for (let i = 0; i < turns; i++) for (const chunk of chunks) stdout.emit('data', chunk);
      const ms = performance.now() - start;
      assert.equal(seen, expected);
      assert.equal(peer.failure, undefined);
      if (sample >= 0) times.push(ms);
    }
    times.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        mode,
        frames: expected,
        samples: times.length,
        p50_ms: times[11],
        p95_ms: times[22],
      }),
    );
  }
}

function retention(): void {
  const gc = globalThis.gc;
  if (!gc) throw new Error('Run --retention with node --expose-gc.');
  const bytes = 256 * 1024;
  const byte = Buffer.from(' ');
  const { stdout, peer } = receiver(() => assert.fail('Whitespace is not a JSON-RPC frame'), Peer);
  gc();
  const before = process.memoryUsage();
  for (let i = 0; i < bytes; i++) stdout.emit('data', byte);
  gc();
  const after = process.memoryUsage();
  console.log(
    JSON.stringify({
      mode: 'one-byte-read-retention',
      bytes,
      heap_delta_bytes: after.heapUsed - before.heapUsed,
      array_buffer_delta_bytes: after.arrayBuffers - before.arrayBuffers,
    }),
  );
  stdout.emit('data', Buffer.from('\n'));
  assert.equal(peer.failure, undefined);
}

if (values.retention) retention();
else latency();
