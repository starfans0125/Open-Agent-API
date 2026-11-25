import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { workerSchema } from '../src/config/config.js';
import { connectWorker } from '../src/fabric/network.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup, waitFor } from './helpers.js';

const nodeKey = 'disposable-acp-usage-fixture-node';
const expected = { input_tokens: 11, output_tokens: 7, total_tokens: 18 };

for (const remote of [false, true]) {
  test(`cancelled ACP turn retains only its confirmed usage (remote=${remote})`, async (t) => {
    const nodeEnv = 'OAA_ACP_USAGE_TEST_NODE';
    if (remote) {
      const previous = process.env[nodeEnv];
      process.env[nodeEnv] = nodeKey;
      t.after(() => {
        if (previous === undefined) delete process.env[nodeEnv];
        else process.env[nodeEnv] = previous;
      });
    }
    const s = await setup(
      undefined,
      remote
        ? {
            nodeKeys: [
              {
                nodeId: 'usage-worker',
                owner: 'owner',
                tokenEnv: nodeEnv,
                agents: ['agent/ack', 'agent/unreported'],
                capabilities: ['native/adapter/ack', 'native/adapter/unreported'],
              },
            ],
          }
        : {},
    );
    const controller = new AbortController();
    let worker: Promise<void> | undefined;
    try {
      const fixture = (mode: string) => ({
        transport: 'acp' as const,
        command: process.execPath,
        args: [path.resolve('test/fixtures/acp-agent.mjs'), mode],
        enabled: true,
      });
      const adapters = { ack: fixture('hang-usage'), unreported: fixture('hang') };
      if (remote) {
        const keyFile = path.join(s.dir, 'node.token');
        await writeFile(keyFile, nodeKey, { mode: 0o600 });
        worker = connectWorker(
          workerSchema.parse({
            nodeId: 'usage-worker',
            owner: 'owner',
            dataDir: path.join(s.dir, 'remote'),
            gatewayUrl: await s.listen(),
            tokenFile: keyFile,
            adapters,
          }),
          controller.signal,
        );
        void worker.catch(() => {});
        // Hello registers the node before the welcome-negotiated capability update arrives.
        await waitFor(
          () =>
            s.hub.inventory('owner').some((node) => {
              const execution = node.execution as { toolFreeReasoning?: string[] } | undefined;
              return (
                node.nodeId === 'usage-worker' &&
                Object.keys(adapters).every((name) =>
                  execution?.toolFreeReasoning?.includes(`adapter/${name}`),
                )
              );
            }),
          10_000,
        );
      } else Object.assign(s.runtime.config.adapters, adapters);

      for (const name of ['ack', 'unreported']) {
        const model = `agent/${name}`;
        s.store.publish(
          'owner',
          makeBundle(
            agent({ id: model, engine: `adapter/${name}`, model: 'default', instructions: '' }),
          ),
        );
        const added = await s.request('POST', '/v1/responses', {
          model,
          input: 'Fixture turn.',
          background: true,
          metadata: { 'oaa.tools_disabled': 'true' },
        });
        assert.ok(added.statusCode < 300, added.body);
        const id: string = added.json().id;
        await waitFor(
          () =>
            s.store
              .history(id)
              .some(
                (event) =>
                  event.type === 'response.output_text.delta' && event.data.delta === 'working...',
              ),
          10_000,
        );
        // A committed terminal retry must read back the same total, not add the turn again.
        const db = s.store.db;
        const exec = db.exec;
        const currentStatus = db.prepare('SELECT status FROM runs WHERE id=?');
        let lostAck = false;
        if (!remote && name === 'ack')
          db.exec = (sql) => {
            exec.call(db, sql);
            if (!lostAck && sql === 'COMMIT' && currentStatus.get(id)?.status === 'interrupted') {
              lostAck = true;
              throw Object.assign(new Error('Fixture: terminal commit acknowledgement lost.'), {
                code: 'ERR_SQLITE_ERROR',
                errcode: 10,
              });
            }
          };
        const stopped = await s.request('POST', `/v1/responses/${id}/cancel`).finally(() => {
          db.exec = exec;
        });
        assert.equal(stopped.statusCode, 200, stopped.body);
        if (!remote && name === 'ack') assert.equal(lostAck, true);
        const run = s.store.run(id);
        assert.equal(run.status, 'interrupted');
        assert.equal(run.error?.code, 'effect_outcome_unknown');
        assert.equal(s.store.steps(id)[0]?.status, 'uncertain');
        assert.deepEqual(run.usage, name === 'ack' ? expected : null);
        assert.equal(run.metadata['oaa.usage_complete'] === 'false', name === 'unreported');
        await s.request('POST', `/v1/responses/${id}/cancel`);
        assert.deepEqual(s.store.run(id).usage, run.usage);
        if (!remote && name === 'ack') {
          const reconcile = await s.request('POST', `/v1/runs/${id}/reconcile`, {
            step_id: s.store.steps(id)[0]!.id,
            outcome: 'not_executed',
          });
          assert.equal(reconcile.statusCode, 200, reconcile.body);
          s.runtime.config.adapters.ack = fixture('stream');
          const resumed = await s.request('POST', `/v1/runs/${id}/resume`);
          assert.ok(resumed.statusCode < 300, resumed.body);
          const completed = await s.kernel.wait(id);
          assert.equal(completed.status, 'completed');
          assert.deepEqual(completed.usage, {
            input_tokens: 22,
            output_tokens: 14,
            total_tokens: 36,
          });
        }
      }
    } finally {
      controller.abort();
      try {
        await worker;
      } finally {
        await s.cleanup();
      }
    }
  });
}
