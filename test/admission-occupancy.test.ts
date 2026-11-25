import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import type { NodeHub } from '../src/fabric/network.js';
import { Admission } from '../src/kernel/admission.js';
import { makeBundle } from '../src/lang/bundle.js';
import type { Store } from '../src/store/store.js';
import { agent, setup } from './helpers.js';

test('occupancy keeps recent executions and reloads durable timing after eviction', async () => {
  const s = await setup();
  try {
    s.store.publish('owner', makeBundle(agent()));
    const completed = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'fixture',
    });
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(completed.json().status, 'completed');
    const runId = String(completed.json().id);
    const setDuration = s.store.prepare(
      "UPDATE run_summaries SET payload=json_set(payload,'$.created_at',0,'$.updated_at',?) WHERE run_id=?",
    );
    setDuration.run(700, runId);
    const cold = 'agent/test';
    const hot = 'agent/hot';
    const agentOf = (id: string) => id.split(':', 1)[0]!;
    const reads: string[] = [];
    const lane = new Admission({
      store: {
        actionWrites: new Set(),
        queuedRun: (id: string) => ({
          id,
          owner: 'owner',
          agentId: agentOf(id),
          digest: 'fixture',
        }),
        bundle: (_owner: string, id: string) => ({ digest: 'fixture', agent: { id } }),
        queuedRunIdentities: (ids: string[]) =>
          new Map(ids.map((id) => [id, { owner: 'owner', agentId: agentOf(id) }])),
        queueReason: () => 'admission',
        recentDurations(owner: string, id: string) {
          reads.push(id);
          return s.store.recentDurations(owner, id);
        },
      } as unknown as Store,
      hub: {} as NodeHub,
      limits: { maxActiveRuns: 1, approvalTimeoutMs: 1000 },
      closing: () => false,
      releaseRun: () => {},
      execute: async () => {},
    });
    let sequence = 0;
    const execute = async (ids: string[]) => {
      for (const id of ids) lane.enqueue(id + ':' + sequence++);
      lane.pump();
      for (let i = 0; i < 5 && lane.tasks.size; i++) await nextTurn();
      assert.equal(lane.tasks.size, 0);
      assert.equal(lane.queue.size, 0);
      assert.equal(lane.active, 0);
    };
    const estimate = () => {
      lane.enqueue(cold + ':probe');
      lane.enqueue('target');
      try {
        return lane.queueInsight('target', 'owner', 'queued')?.estimated_start_ms;
      } finally {
        lane.queue.remove(cold + ':probe');
        lane.queue.remove('target');
      }
    };
    await execute([cold]);
    assert.equal(estimate(), 700);
    await execute([cold, cold, cold, cold, cold, hot]);
    await execute(Array.from({ length: 1022 }, (_, i) => 'agent/filler-' + i));
    const profiles = (lane as unknown as { occupancy: Map<string, number[]> }).occupancy;
    const key = (id: string) => JSON.stringify(['owner', id]);
    assert.equal(profiles.size, 1024);
    assert.equal(profiles.get(key(cold))?.length, 6);
    estimate();
    assert.deepEqual(reads, [cold], 'polling uses observed samples without renewing recency');
    setDuration.run(27_000, runId);
    await execute([
      ...Array.from({ length: 52 }, () => hot),
      'agent/overflow-1',
      'agent/overflow-2',
    ]);
    assert.equal(profiles.size, 1024);
    assert.equal(profiles.has(key(cold)), false);
    assert.equal(
      profiles.get(key(hot))?.length,
      50,
      'recent executions renew and bound the profile',
    );
    assert.equal(estimate(), 27_000, 'eviction discards the old cached database sample too');
    assert.deepEqual(reads, [cold, cold]);
    assert.equal(lane.slotBreaches, 0);
  } finally {
    await s.cleanup();
  }
});
