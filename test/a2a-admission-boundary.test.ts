import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup, token } from './helpers.js';

test('A2A distinguishes a mismatched or missing reply from a confirmed terminal task', async (t) => {
  const s = await setup();
  const file = path.join(s.dir, 'append-only-records.txt');
  const foreign = 'text from an unrelated call';
  const methods: string[] = [];
  const peer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    methods.push(method);
    if (method !== 'SendStreamingMessage') {
      res.writeHead(404).end();
      return;
    }
    const scenario = params.message.parts[0].text;
    await appendFile(file, `${scenario}\n`);
    const rpc = (result: unknown, responseId = id) => ({ jsonrpc: '2.0', id: responseId, result });
    const task = {
      id: 'original-task',
      contextId: 'original-context',
      status: { state: 'TASK_STATE_COMPLETED' },
      artifacts: [{ parts: [{ text: foreign }] }],
    };
    const json = (body: unknown) =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (scenario === 'http-error') return res.writeHead(502).end();
    if (scenario === 'rpc-error')
      return json({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'peer processing error' },
      });
    if (scenario === 'wrong-id') return json(rpc({ task }, 'another-send'));
    if (scenario === 'wrong-role')
      return json(rpc({ message: { role: 'ROLE_USER', parts: [{ text: foreign }] } }));
    if (scenario === 'task-switch') {
      const frames = [
        rpc({ task: { ...task, status: { state: 'TASK_STATE_WORKING' }, artifacts: [] } }),
        rpc({ task: { ...task, id: 'unrelated-task' } }),
      ];
      return res
        .writeHead(200, { 'Content-Type': 'text/event-stream' })
        .end(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''));
    }
    return json(rpc({ task: { ...task, status: { state: 'TASK_STATE_FAILED' }, artifacts: [] } }));
  });
  try {
    peer.listen(0, '127.0.0.1');
    await once(peer, 'listening');
    const address = peer.address();
    assert.ok(address && typeof address !== 'string');
    s.runtime.config.adapters.peer = {
      transport: 'a2a',
      enabled: true,
      protocolVersion: '1.0',
      url: `http://127.0.0.1:${address.port}/rpc`,
    };
    s.store.publish(
      'owner',
      makeBundle(
        agent({
          id: 'agent/peer',
          engine: 'adapter/peer',
          model: 'default',
          instructions: '',
        }),
      ),
    );

    const expectedWrites: string[] = [];
    for (const [scenario, reason] of [
      ['http-error', 'adapter_failed'],
      ['rpc-error', 'adapter_failed'],
      ['wrong-id', 'invalid_protocol'],
      ['wrong-role', 'invalid_protocol'],
      ['task-switch', 'invalid_protocol'],
      ['confirmed-failed', 'adapter_incomplete'],
    ] as const) {
      await t.test(scenario, async () => {
        expectedWrites.push(scenario);
        const headers = { 'idempotency-key': scenario };
        const request = { model: 'agent/peer', input: scenario, background: true };
        const admitted = await s.request('POST', '/v1/responses', request, token, headers);
        assert.ok(admitted.statusCode < 300, admitted.body);
        const id: string = admitted.json().id;
        const run = await s.kernel.wait(id);
        const [step] = s.store.steps(id);
        assert.ok(step);
        assert.equal(run.output.length, 0);
        if (scenario === 'confirmed-failed') {
          assert.equal(run.status, 'failed');
          assert.equal(step.status, 'failed');
        } else {
          assert.equal(run.status, 'interrupted');
          assert.equal(run.error?.code, 'effect_outcome_unknown');
          assert.equal(step.status, 'uncertain');
          const resume = await s.request('POST', `/v1/runs/${id}/resume`);
          assert.equal(resume.statusCode, 409);
          assert.equal(resume.json().error.code, 'reconciliation_required');
          const read = await s.request('GET', `/v1/runs/${id}/steps/${step.id}/a2a-task`);
          assert.equal(read.statusCode, 409);
          assert.equal(read.json().error.code, 'a2a_receipt_unavailable');
        }
        assert.equal(step.error, reason);
        const repeat = await s.request('POST', '/v1/responses', request, token, headers);
        assert.equal(repeat.json().id, id);
        const changed = await s.request(
          'POST',
          '/v1/responses',
          { ...request, input: 'different' },
          token,
          headers,
        );
        assert.equal(changed.statusCode, 409);
        assert.equal(changed.json().error.code, 'idempotency_conflict');
        assert.deepEqual((await readFile(file, 'utf8')).trimEnd().split('\n'), expectedWrites);
        assert.deepEqual(
          methods,
          expectedWrites.map(() => 'SendStreamingMessage'),
        );
      });
    }
  } finally {
    peer.closeAllConnections();
    await new Promise<void>((resolve) => peer.close(() => resolve()));
    await s.cleanup();
  }
});
