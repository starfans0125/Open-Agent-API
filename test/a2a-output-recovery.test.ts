import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { workerSchema } from '../src/config/config.js';
import { connectWorker } from '../src/fabric/network.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup, token, waitFor } from './helpers.js';

const nodeToken = 'disposable-a2a-output-test-worker-credential';
const scenarios = [
  'direct-terminal',
  'readback-terminal',
  'still-working',
  'message-only',
] as const;
type Scenario = (typeof scenarios)[number];

for (const remote of [false, true]) {
  test(`A2A output publication failure retains read-only recovery (remote=${remote})`, async (t) => {
    const controller = new AbortController();
    if (remote) {
      const previousToken = process.env.OAA_A2A_OUTPUT_TEST_NODE;
      process.env.OAA_A2A_OUTPUT_TEST_NODE = nodeToken;
      t.after(() => {
        if (previousToken === undefined) delete process.env.OAA_A2A_OUTPUT_TEST_NODE;
        else process.env.OAA_A2A_OUTPUT_TEST_NODE = previousToken;
      });
    }
    const s = await setup(
      undefined,
      remote
        ? {
            nodeKeys: [
              {
                nodeId: 'output-peer-node',
                owner: 'owner',
                tokenEnv: 'OAA_A2A_OUTPUT_TEST_NODE',
                agents: ['agent/peer'],
                capabilities: ['native/adapter/peer'],
              },
            ],
          }
        : {},
    );
    const file = path.join(s.dir, 'append-only-records.txt');
    const methods: string[] = [];
    const cancelled = new Set<string>();
    const answer = (scenario: Scenario) => `original result for ${scenario}`;
    const peer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      methods.push(method);
      const scenario = (
        method === 'SendStreamingMessage' ? params.message.parts[0].text : params.id
      ) as Scenario;
      assert.ok(scenarios.includes(scenario));
      const contextId = `context-${scenario}`;
      const artifact = { parts: [{ text: answer(scenario) }] };
      const snapshot = (state: string) => ({
        id: scenario,
        contextId,
        status: { state },
        ...(state === 'TASK_STATE_COMPLETED' ? { artifacts: [artifact] } : {}),
      });
      const rpc = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result });
      const json = (result: unknown) =>
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(rpc(result));
      if (method === 'CancelTask') {
        cancelled.add(scenario);
        return json(snapshot('TASK_STATE_CANCELED'));
      }
      if (method === 'GetTask')
        return json(
          snapshot(cancelled.has(scenario) ? 'TASK_STATE_CANCELED' : 'TASK_STATE_COMPLETED'),
        );
      assert.equal(method, 'SendStreamingMessage');
      // This downstream deliberately does not de-duplicate side effects.
      await appendFile(file, `${scenario}\n`);
      if (scenario === 'direct-terminal') return json({ task: snapshot('TASK_STATE_COMPLETED') });
      if (scenario === 'message-only')
        return json({
          message: {
            role: 'ROLE_AGENT',
            messageId: 'direct-reply',
            contextId,
            parts: artifact.parts,
          },
        });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${rpc({ task: snapshot('TASK_STATE_WORKING') })}\n\n`);
      if (scenario === 'readback-terminal') return res.end();
      res.write(`data: ${rpc({ artifactUpdate: { taskId: scenario, contextId, artifact } })}\n\n`);
      return undefined;
    });
    let worker: Promise<void> | undefined;
    try {
      peer.listen(0, '127.0.0.1');
      await once(peer, 'listening');
      const address = peer.address();
      assert.ok(address && typeof address !== 'string');
      const adapter = {
        transport: 'a2a' as const,
        enabled: true,
        protocolVersion: '1.0' as const,
        url: `http://127.0.0.1:${address.port}/rpc`,
      };
      if (remote) {
        const tokenFile = path.join(s.dir, 'node.token');
        await writeFile(tokenFile, nodeToken, { mode: 0o600 });
        worker = connectWorker(
          workerSchema.parse({
            nodeId: 'output-peer-node',
            owner: 'owner',
            dataDir: path.join(s.dir, 'remote-worker'),
            gatewayUrl: await s.listen(),
            tokenFile,
            adapters: { peer: adapter },
          }),
          controller.signal,
        );
        void worker.catch(() => {});
        await waitFor(() =>
          s.hub
            .inventory('owner')
            .some(
              (node) =>
                node.nodeId === 'output-peer-node' &&
                (node.execution as { a2aTaskRecoveryVersion?: number } | undefined)
                  ?.a2aTaskRecoveryVersion === 1,
            ),
        );
      } else s.runtime.config.adapters.peer = adapter;
      s.store.publish(
        'owner',
        makeBundle(
          agent({ id: 'agent/peer', engine: 'adapter/peer', model: 'default', instructions: '' }),
        ),
      );
      s.store.db.exec(`CREATE TRIGGER refuse_test_output BEFORE INSERT ON events
        WHEN NEW.type='response.output_item.added'
        BEGIN SELECT RAISE(ABORT, 'fixture output publication rejected'); END`);

      for (const scenario of scenarios) {
        await t.test(scenario, async () => {
          const from = methods.length;
          const input = { model: 'agent/peer', input: scenario, background: true };
          const headers = { 'idempotency-key': scenario };
          const admitted = await s.request('POST', '/v1/responses', input, token, headers);
          assert.ok(admitted.statusCode < 300, admitted.body);
          const id: string = admitted.json().id;
          const run = await s.kernel.wait(id);
          const [step] = s.store.steps(id);
          assert.ok(step);
          const hasReceipt = scenario !== 'message-only';
          const status = hasReceipt ? 'interrupted' : 'failed';
          assert.equal(run.status, status);
          assert.equal(
            run.error?.code,
            hasReceipt ? 'effect_outcome_unknown' : 'persistence_failed',
          );
          assert.equal(step.status, hasReceipt ? 'uncertain' : 'failed');
          assert.equal(step.error, 'persistence_failed');
          assert.equal(run.output.length, 0);
          assert.deepEqual(methods.slice(from), [
            'SendStreamingMessage',
            ...(scenario === 'readback-terminal' ? ['GetTask'] : []),
            ...(scenario === 'still-working' ? ['CancelTask'] : []),
          ]);

          const inspect = `/v1/runs/${id}/steps/${step.id}/a2a-task`;
          const before = methods.length;
          const observed = await s.request('GET', inspect);
          assert.equal(observed.statusCode, hasReceipt ? 200 : 409, observed.body);
          if (hasReceipt) {
            assert.deepEqual(observed.json(), {
              evidence: 'a2a_task_observation',
              ...(scenario === 'still-working'
                ? { state: 'canceled' }
                : { state: 'completed', text: answer(scenario) }),
            });
          } else assert.equal(observed.json().error.code, 'a2a_receipt_unavailable');
          const stored = s.store.run(id, 'owner');
          assert.equal(stored.status, status);
          assert.equal(stored.output.length, 0);
          const resume = await s.request('POST', `/v1/runs/${id}/resume`);
          assert.equal(resume.statusCode, 409);
          assert.equal(
            resume.json().error.code,
            hasReceipt ? 'reconciliation_required' : 'not_resumable',
          );
          const repeat = await s.request('POST', '/v1/responses', input, token, headers);
          assert.equal(repeat.json().id, id);
          assert.deepEqual(methods.slice(before), hasReceipt ? ['GetTask'] : []);
        });
      }
      assert.deepEqual((await readFile(file, 'utf8')).trimEnd().split('\n'), [...scenarios]);

      if (!remote) {
        await t.test(
          'ordinary model output failure does not imply a native side effect',
          async () => {
            s.store.publish('owner', makeBundle(agent({ id: 'agent/control' })));
            const admitted = await s.request('POST', '/v1/responses', {
              model: 'agent/control',
              input: 'fixture',
              background: true,
            });
            assert.ok(admitted.statusCode < 300, admitted.body);
            const run = await s.kernel.wait(admitted.json().id);
            assert.equal(run.status, 'failed');
            assert.equal(run.error?.code, 'persistence_failed');
          },
        );
      }
    } finally {
      controller.abort();
      try {
        await worker;
      } finally {
        peer.closeAllConnections();
        await new Promise<void>((resolve) => peer.close(() => resolve()));
        await s.cleanup();
      }
    }
  });
}
