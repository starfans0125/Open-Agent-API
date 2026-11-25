import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Store } from '../src/store/store.js';

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '768' },
    chars: { type: 'string', default: '98304' },
    mode: { type: 'string', default: 'bounded' },
  },
});
const runs = Number(values.runs);
const chars = Number(values.chars);
assert.ok(Number.isInteger(runs) && runs >= 1 && runs <= 4096);
assert.ok(Number.isInteger(chars) && chars >= 1 && chars <= 190_000);
assert.ok(values.mode === 'bounded' || values.mode === 'materialized');
const gc = global.gc;
assert.ok(gc, 'Run with node --expose-gc');
const root = await mkdtemp(path.join(tmpdir(), 'oaa-recovery-scan-'));
let store: Store | undefined;
try {
  store = new Store(root);
  const db = store.db;
  const insert = db.prepare(
    'INSERT INTO runs(id,owner,agent_id,session_id,status,payload) VALUES(?,?,?,?,?,?)',
  );
  const baseline = db.prepare(
    'INSERT INTO run_output_baselines(run_id,cursor,payload) VALUES(?,0,?)',
  );
  const suffix = 'x'.repeat(chars);
  db.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < runs; i++) {
    const id = 'fixture-' + i;
    insert.run(
      id,
      'owner',
      'agent/fixture',
      id,
      'queued',
      JSON.stringify({
        id,
        owner: 'owner',
        agentId: 'agent/fixture',
        sessionId: id,
        status: 'queued',
        digest: 'fixture',
        input: id + suffix,
        updatedAt: 0,
        route: { id: 'fixture', model: 'fixture' },
        metadata: {},
        fileIds: [],
        artifactIds: [],
        checkpoint: { messages: [{ role: 'user', content: id + suffix }] },
      }),
    );
    baseline.run(id, '[]');
  }
  db.exec('COMMIT');
  gc();
  const before = process.memoryUsage().heapUsed;
  const candidates =
    values.mode === 'materialized'
      ? store.allRuns(['queued', 'requires_action'])
      : store.recoveryRuns(['queued', 'requires_action']);
  let visited = 0;
  let peak = 0;
  for (const run of candidates) {
    assert.equal(run.id, 'fixture-' + visited++);
    assert.equal(run.checkpoint.messages[0]!.content.length, run.id.length + chars);
    if (visited === 1 || visited === runs || visited % 64 === 0) {
      gc();
      peak = Math.max(peak, process.memoryUsage().heapUsed - before);
      assert.equal(run.input.length, run.id.length + chars);
    }
  }
  assert.equal(visited, runs);
  console.log(
    JSON.stringify({
      runs,
      chars,
      mode: values.mode,
      visited,
      sampled_post_gc_heap_delta_bytes: peak,
    }),
  );
} finally {
  store?.close();
  await rm(root, { recursive: true, force: true });
}
