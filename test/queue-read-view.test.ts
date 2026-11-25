import assert from 'node:assert/strict';
import test from 'node:test';
import { Fault } from '../src/core/util.js';
import type { Admission } from '../src/kernel/admission.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, secondToken, setup, waitFor } from './helpers.js';
import { queueViewFixture } from './queue-view-fixture.js';

test('cold queue views share metadata reads without loading queued payloads', async (t) => {
  const s = await queueViewFixture();
  try {
    const { admission } = s.kernel as unknown as { admission: Admission };
    admission.enqueue('unavailable-queue-entry');
    admission.queue.prioritize('unavailable-queue-entry');
    const fullReads = t.mock.method(s.store, 'run', s.store.run.bind(s.store));
    const read = s.store.queuedRunIdentities.bind(s.store);
    const metadata = t.mock.method(s.store, 'queuedRunIdentities', read);
    const state = await s.request('GET', `/v1/runs/${s.target}/state`);
    assert.equal(state.statusCode, 200, state.body);
    assert.equal(state.json().queue.ahead, 12);
    assert.equal(state.json().queue.position, 13);
    assert.equal(metadata.mock.callCount(), 1);

    const overview = await s.request('GET', '/v1/overview');
    assert.equal(overview.statusCode, 200, overview.body);
    assert.equal(
      overview.json().runs.find((r: { id: string }) => r.id === s.target)?.queue.ahead,
      12,
    );
    assert.equal(metadata.mock.callCount(), 2, 'the overview shares one prefix read');
    const other = await s.request('GET', '/v1/overview', undefined, secondToken);
    assert.equal(other.statusCode, 200, other.body);
    assert.ok(other.json().runs.every((r: { id: string }) => r.id !== s.target));
    assert.equal(
      other.json().runs.find((r: { id: string }) => r.id === s.ahead.at(-1))?.queue.ahead,
      11,
    );
    assert.equal(fullReads.mock.callCount(), 0);
    assert.equal(s.driver.calls, 1, 'inspection did not dispatch queued work');
  } finally {
    await s.cleanup();
  }
});

test('queue estimates use the persisted backup agent after a real fallback is requeued', async (t) => {
  const fail = Promise.withResolvers<void>();
  const finishBlocker = Promise.withResolvers<void>();
  let downStarted = false;
  let blockerStarted = false;
  const s = await setup(
    new FixtureModel(async (a) => {
      if (a.id === 'agent/down') {
        downStarted = true;
        await fail.promise;
        throw new Fault('upstream_unavailable', 'fixture primary unavailable', 503);
      }
      if (a.id === 'agent/blocker') {
        blockerStarted = true;
        await finishBlocker.promise;
      }
      return { text: 'fixture' };
    }),
    { maxActiveRuns: 1 },
  );
  try {
    for (const id of ['agent/down', 'agent/backup', 'agent/blocker'])
      s.store.publish('owner', makeBundle(agent({ id })));
    const submit = async (model: string, metadata?: Record<string, string>) => {
      const response = await s.request('POST', '/v1/responses', {
        model,
        input: 'fixture',
        background: true,
        metadata,
      });
      assert.equal(response.statusCode, 200, response.body);
      return String(response.json().id);
    };
    const fallback = await submit('agent/down', { 'oaa.agent_fallback': 'agent/backup' });
    await waitFor(() => downStarted);
    await submit('agent/blocker');
    fail.resolve();
    await waitFor(() => blockerStarted);
    assert.equal(s.store.runIdentity(fallback, 'owner').status, 'queued');
    assert.equal(s.store.runIdentity(fallback, 'owner').agentId, 'agent/backup');
    const target = await submit('agent/blocker');
    const read = t.mock.method(s.store, 'recentDurations', (_owner: string, id: string) =>
      id === 'agent/backup' ? [50_000] : [1_000],
    );
    const response = await s.request('GET', `/v1/runs/${target}/state`);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().queue.ahead, 1);
    assert.ok(response.json().queue.estimated_start_ms >= 50_000);
    assert.deepEqual(
      read.mock.calls.map((call) => call.arguments[1]),
      ['agent/blocker', 'agent/backup'],
    );
    assert.equal(s.driver.calls, 2);
  } finally {
    fail.resolve();
    finishBlocker.resolve();
    await s.cleanup();
  }
});
