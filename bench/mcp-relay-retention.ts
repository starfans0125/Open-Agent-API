import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openCallerRelay, type CallerRelay } from '../src/engines/caller-relay.js';
import { waitFor } from '../test/helpers.js';

const dir = await mkdtemp(path.join(os.tmpdir(), 'oaa-relay-retention-'));
const sampleFile = path.join(dir, 'samples.jsonl');
const probe = fileURLToPath(new URL('./soak-probe.js', import.meta.url));
const client = new Client({ name: 'relay-retention-bench', version: '1.0.0' });

async function liveHeap(): Promise<number> {
  const after = Date.now();
  let heap: number[] = [];
  await waitFor(async () => {
    heap = (await readFile(sampleFile, 'utf8'))
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line) as { t: number; heap_used?: number })
      .filter((sample) => sample.t > after && typeof sample.heap_used === 'number')
      .map((sample) => sample.heap_used!);
    return heap.length >= 3;
  }, 10_000);
  return heap.slice(0, 3).sort((a, b) => a - b)[1]!;
}

const batch = 128;
async function calls(count: number): Promise<void> {
  for (let i = 0; i < count; i += batch)
    await Promise.all(
      Array.from({ length: Math.min(batch, count - i) }, async (_, j) => {
        const value = i + j;
        const result = await client.callTool({ name: 'echo', arguments: { value } }, undefined, {
          timeout: 10_000,
        });
        assert.equal(result.isError, undefined);
        assert.deepEqual(result.content, [{ type: 'text', text: String(value) }]);
      }),
    );
}

let relay: CallerRelay | undefined;
try {
  relay = await openCallerRelay(
    dir,
    [{ name: 'echo', parameters: { type: 'object' } }],
    async (event) => {
      const args = event.data.arguments as { value?: number } | undefined;
      return { output: String(args?.value) };
    },
  );
  await client.connect(
    new StdioClientTransport({
      command: relay.server.command,
      args: ['--expose-gc', '--import', probe, ...relay.server.args],
      env: { SOAK_PROBE_FILE: sampleFile, SOAK_PROBE_MS: '150' },
      stderr: 'pipe',
    }),
  );
  await calls(1_024);
  const warm = await liveHeap();
  for (let completed = 4096; completed <= 12_288; completed += 4096) {
    await calls(4096);
    const heap = await liveHeap();
    console.log(
      JSON.stringify({
        completed_after_warmup: completed,
        warmed_heap_bytes: warm,
        live_heap_bytes: heap,
        live_heap_delta_bytes: heap - warm,
      }),
    );
  }
} finally {
  try {
    await client.close();
  } finally {
    try {
      await relay?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
