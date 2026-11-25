import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { workerSchema } from '../src/config/config.js';
import { connectWorker } from '../src/fabric/network.js';
import { secondToken, token, waitFor } from './helpers.js';

const nodeToken = 'disposable-a2a-recovery-test-worker-credential';
const peerToken = 'disposable-a2a-recovery-test-peer-credential';
const narrowToken = 'disposable-a2a-recovery-test-restricted-key';
const task = 'task-durable-peer-only';
const taskContext = 'context-durable-peer-only';
const rpcResponse = (id: unknown, result: unknown) =>
  JSON.stringify({ jsonrpc: '2.0', id, result });

for (const [remote, acknowledged] of [
  [false, true],
  [true, true],
  [false, false],
  [true, false],
] as const) {
  test(`A2A restart never re-dispatches (remote=${remote}, acknowledged=${acknowledged})`, async () => {
    const protocolVersion = remote ? '0.3' : '1.0';
    const sendMethod = remote ? 'message/stream' : 'SendStreamingMessage';
    const getMethod = remote ? 'tasks/get' : 'GetTask';
    const state = (value: string) => (remote ? value : `TASK_STATE_${value.toUpperCase()}`);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oaa-a2a-recover-'));
    const gatewayDir = path.join(dir, 'gateway');
    const log = path.join(dir, 'downstream-writes.txt');
    const methods: string[] = [];
    let writes = 0;
    let snapshot: 'working' | 'completed' | 'missing' | 'wrong-context' = 'working';
    const peer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      assert.equal(req.headers.authorization, `Bearer ${peerToken}`);
      methods.push(input.method as string);
      if (input.method === sendMethod) {
        // No operation-key de-duplication at this sink: a duplicate send would add a second write.
        await appendFile(log, 'write\n');
        writes++;
        if (!acknowledged) return; // The side effect exists but not even the response headers were sent.
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const initial = { id: task, contextId: taskContext, status: { state: state('working') } };
        res.write(
          `data: ${rpcResponse(input.id, remote ? { kind: 'task', ...initial } : { task: initial })}\n\n`,
        );
      } else if (input.method === getMethod) {
        assert.deepEqual(input.params, { id: task });
        if (snapshot === 'missing') {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          rpcResponse(input.id, {
            id: task,
            contextId: snapshot === 'wrong-context' ? 'other-context' : taskContext,
            status: { state: state(snapshot === 'working' ? 'working' : 'completed') },
            ...(snapshot === 'completed'
              ? { artifacts: [{ parts: [{ text: 'original side effect confirmed' }] }] }
              : {}),
          }),
        );
      } else {
        // Original worker shutdown can cancel its live lease. Lookup itself must not cancel.
        res.writeHead(409).end();
      }
    });
    const children: ReturnType<typeof fork>[] = [];
    let stopWorker: (() => Promise<void>) | undefined;
    const disconnectWorker = async () => {
      const stop = stopWorker;
      stopWorker = undefined;
      await stop?.();
    };
    try {
      peer.listen(0, '127.0.0.1');
      await once(peer, 'listening');
      const address = peer.address();
      assert.ok(address && typeof address !== 'string');
      const adapters = {
        peer: {
          transport: 'a2a',
          enabled: true,
          protocolVersion,
          url: `http://127.0.0.1:${address.port}/rpc`,
          tokenEnv: 'OAA_A2A_TEST_PEER',
        },
      };
      const config = {
        dataDir: gatewayDir,
        port: 0,
        keys: [
          { name: 'owner', owner: 'owner', scopes: ['admin'], tokenEnv: 'OAA_A2A_TEST_OWNER' },
          { name: 'second', owner: 'second', scopes: ['admin'], tokenEnv: 'OAA_A2A_TEST_SECOND' },
          { name: 'narrow', owner: 'owner', scopes: ['read'], tokenEnv: 'OAA_A2A_TEST_NARROW' },
        ],
        ...(remote
          ? {
              nodeKeys: [
                {
                  nodeId: 'peer-node',
                  owner: 'owner',
                  tokenEnv: 'OAA_A2A_TEST_NODE',
                  agents: ['agent/peer'],
                  capabilities: ['native/adapter/peer'],
                },
              ],
            }
          : {
              localWorker: {
                nodeId: 'local',
                owner: 'owner',
                dataDir: path.join(dir, 'worker'),
                adapters,
              },
            }),
      };
      const cfg = path.join(dir, 'gateway.json');
      await writeFile(cfg, JSON.stringify(config));
      const start = async (peerCredential = peerToken, workerCredential = nodeToken) => {
        const child = fork(path.resolve('dist/test/fixtures/a2a-recovery-gateway.js'), [cfg], {
          env: {
            ...process.env,
            OAA_A2A_TEST_PEER: peerCredential,
            OAA_A2A_TEST_OWNER: token,
            OAA_A2A_TEST_SECOND: secondToken,
            OAA_A2A_TEST_NARROW: narrowToken,
            OAA_A2A_TEST_NODE: workerCredential,
          },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        children.push(child);
        let errors = '';
        child.stderr?.on('data', (chunk) => {
          errors += chunk.toString();
        });
        const ready = await Promise.race([
          once(child, 'message', { signal: AbortSignal.timeout(15000) }),
          once(child, 'exit').then(() => {
            throw new Error(`Gateway fixture exited: ${errors}`);
          }),
        ]);
        return { child, url: (ready[0] as { url: string }).url };
      };
      const request = (url: string, target: string, auth = token, body?: unknown, key?: string) =>
        fetch(url + target, {
          signal: AbortSignal.timeout(15000),
          headers: {
            authorization: `Bearer ${auth}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(key ? { 'idempotency-key': key } : {}),
          },
          ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        });
      const join = async (url: string, workerCredential = nodeToken) => {
        if (!remote) return;
        const controller = new AbortController();
        const tokenFile = path.join(dir, 'worker.token');
        await writeFile(tokenFile, workerCredential, { mode: 0o600 });
        const prior = process.env.OAA_A2A_TEST_PEER;
        process.env.OAA_A2A_TEST_PEER = peerToken;
        const worker = connectWorker(
          workerSchema.parse({
            nodeId: 'peer-node',
            owner: 'owner',
            dataDir: path.join(dir, 'worker'),
            gatewayUrl: url,
            tokenFile,
            adapters,
          }),
          controller.signal,
        );
        void worker.catch(() => {});
        stopWorker = async () => {
          controller.abort();
          try {
            await worker;
          } finally {
            if (prior === undefined) delete process.env.OAA_A2A_TEST_PEER;
            else process.env.OAA_A2A_TEST_PEER = prior;
          }
        };
        await waitFor(async () => {
          const r = await request(url, '/v1/nodes');
          const data = (await r.json()) as {
            data?: { nodeId: string; execution?: { a2aTaskRecoveryVersion?: number } }[];
          };
          return (
            r.ok &&
            !!data.data?.some(
              (n) => n.nodeId === 'peer-node' && n.execution?.a2aTaskRecoveryVersion === 1,
            )
          );
        }, 10000);
      };

      const first = await start();
      await join(first.url);
      const input = { model: 'agent/peer', input: 'write one controlled record', background: true };
      const accepted = await request(first.url, '/v1/responses', token, input, 'operation-1');
      assert.ok(accepted.ok, await accepted.clone().text());
      const runId = ((await accepted.json()) as { id: string }).id;
      const db = new DatabaseSync(path.join(gatewayDir, 'state.sqlite'), { readOnly: true });
      let stepId = '';
      try {
        await waitFor(() => {
          const found = db
            .prepare(
              `SELECT s.id,a.valid FROM steps s LEFT JOIN a2a_task_receipts a ON s.id=a.step_id
                WHERE s.run_id=? AND json_extract(s.payload,'$.status')='running'`,
            )
            .get(runId);
          stepId = String(found?.id ?? '');
          return writes === 1 && !!stepId && found?.valid === (acknowledged ? 1 : null);
        }, 10000);
      } finally {
        db.close();
      }
      assert.equal(await readFile(log, 'utf8'), 'write\n');
      const beforeExit = once(first.child, 'exit');
      first.child.kill('SIGKILL');
      await beforeExit;
      await disconnectWorker();

      const restarted = await start();
      await join(restarted.url);
      const prefix = `/v1/runs/${runId}`;
      const route = `${prefix}/steps/${stepId}/a2a-task`;
      const visible = await request(restarted.url, prefix);
      const raw = await visible.text();
      assert.equal(JSON.parse(raw).status, 'interrupted');
      assert.ok(!raw.includes(task) && !raw.includes(taskContext));
      const wireBefore = methods.length;
      assert.equal((await request(restarted.url, route, narrowToken)).status, 403);
      assert.equal((await request(restarted.url, route, secondToken)).status, 404);
      assert.equal(
        (await request(restarted.url, `${prefix}/steps/not-this-step/a2a-task`)).status,
        409,
      );
      assert.equal(methods.length, wireBefore);
      if (acknowledged) {
        assert.deepEqual(await (await request(restarted.url, route)).json(), {
          evidence: 'a2a_task_observation',
          state: 'working',
        });
        snapshot = 'missing';
        const missing = await request(restarted.url, route);
        assert.equal(missing.status, 502);
        assert.equal(
          ((await missing.json()) as { error: { code: string } }).error.code,
          'a2a_recovery_unconfirmed',
        );
        snapshot = 'wrong-context';
        assert.equal((await request(restarted.url, route)).status, 502);
        snapshot = 'completed';
        const result = await request(restarted.url, route);
        assert.equal(result.status, 200, await result.clone().text());
        assert.deepEqual(await result.json(), {
          evidence: 'a2a_task_observation',
          state: 'completed',
          text: 'original side effect confirmed',
        });
        assert.deepEqual(
          methods.slice(wireBefore),
          Array.from({ length: 4 }, () => getMethod),
        );
      } else {
        const missing = await request(restarted.url, route);
        assert.equal(missing.status, 409);
        assert.equal(
          ((await missing.json()) as { error: { code: string } }).error.code,
          'a2a_receipt_unavailable',
        );
        const resume = await request(restarted.url, `${prefix}/resume`, token, {});
        assert.equal(resume.status, 409);
        assert.equal(
          ((await resume.json()) as { error: { code: string } }).error.code,
          'reconciliation_required',
        );
      }
      const repeat = await request(restarted.url, '/v1/responses', token, input, 'operation-1');
      assert.equal(((await repeat.json()) as { id: string }).id, runId);
      const conflict = await request(
        restarted.url,
        '/v1/responses',
        token,
        { ...input, input: 'different request' },
        'operation-1',
      );
      assert.equal(conflict.status, 409);
      assert.equal(
        ((await conflict.json()) as { error: { code: string } }).error.code,
        'idempotency_conflict',
      );
      const status = (await (await request(restarted.url, prefix)).json()) as {
        status: string;
        steps: { status: string }[];
      };
      assert.equal(status.status, 'interrupted');
      assert.equal(status.steps[0]?.status, 'uncertain');
      assert.equal(await readFile(log, 'utf8'), 'write\n');
      if (!acknowledged) {
        assert.deepEqual(methods, [sendMethod]);
        return;
      }

      await disconnectWorker();
      const done = once(restarted.child, 'exit', { signal: AbortSignal.timeout(10000) });
      restarted.child.send('close');
      await done;
      const rotatedNode = 'a-different-a2a-worker-credential';
      const changed = remote
        ? await start(peerToken, rotatedNode)
        : await start('a-different-a2a-peer-credential');
      await join(changed.url, rotatedNode);
      const before = methods.length;
      assert.equal((await request(changed.url, route)).status, remote ? 503 : 409);
      assert.equal(methods.length, before, 'no read or resend may reach a changed peer or worker');
    } finally {
      try {
        await disconnectWorker();
      } finally {
        for (const child of children)
          if (child.exitCode === null && child.signalCode === null) {
            const done = once(child, 'exit');
            child.kill('SIGKILL');
            await done;
          }
        peer.closeAllConnections();
        await new Promise<void>((resolve) => peer.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
}
