import assert from 'node:assert/strict';
import path from 'node:path';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, secondToken, setup, token, waitFor } from './helpers.js';

/** Two real gateway queues sharing one occupied slot, with no live model calls. */
export async function queueViewFixture(perOwner = 12, inputChars = 150_000) {
  const release = Promise.withResolvers<void>();
  const driver = new FixtureModel(async () => {
    await release.promise;
    return { text: 'fixture' };
  });
  const s = await setup(driver, { maxActiveRuns: 1 });
  const cleanup = async () => {
    release.resolve();
    await s.cleanup();
  };
  try {
    s.store.publish('owner', makeBundle(agent()));
    s.store.publish('second', makeBundle(agent({ id: 'agent/second' })));
    const worker = {
      ...s.config.localWorker!,
      nodeId: 'second-fixture',
      owner: 'second',
      dataDir: path.join(s.dir, 'worker-second'),
    };
    s.hub.addLocal(
      {
        nodeId: worker.nodeId,
        owner: 'second',
        token: 'local',
        agents: ['*'],
        capabilities: ['*'],
      },
      new WorkerRuntime(worker, new Map(), new Map([['fixture', driver]])),
    );
    const submit = async (key: string, text: string) => {
      const response = await s.request(
        'POST',
        '/v1/responses',
        { model: key === token ? 'agent/test' : 'agent/second', input: text, background: true },
        key,
      );
      assert.equal(response.statusCode, 200, response.body);
      return String(response.json().id);
    };
    await submit(token, 'occupy the only fixture slot');
    await waitFor(() => driver.calls === 1);
    const ahead: string[] = [];
    const text = 'x'.repeat(inputChars);
    for (let i = 0; i < perOwner; i++) {
      ahead.push(await submit(token, `own ${i} ${text}`));
      ahead.push(await submit(secondToken, `foreign ${i} ${text}`));
    }
    const target = await submit(token, 'inspect the queue');
    return { ...s, target, ahead, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
