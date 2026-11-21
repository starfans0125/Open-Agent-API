import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import type { ArtifactPayload, Work } from '../src/core/contracts.js';
import { Fault, sha } from '../src/core/util.js';
import { RemoteExecutor } from '../src/fabric/network.js';
import { ReceivedResultFault } from '../src/fabric/artifact-transfer.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';
import { persistWorkerArtifact } from '../src/store/large-artifacts.js';
import { ArtifactPublication } from '../src/store/artifact-publication.js';
import { agent, FixtureModel, principal, setup, waitFor } from './helpers.js';

// Exercise the actual framing, gateway executor and SQLite store on loopback.
// The enrolled peer supplies deterministic artifacts; the process test covers certificate-verified WSS.
async function wire(t: TestContext) {
  const s = await setup(undefined, { leaseMs: 60_000 }),
    base = await s.listen(),
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  const key = s.auth.enroll(principal, 'fixture', ['*'], ['*']);
  s.hub.credentials.push(key.credential);
  const peer = new WebSocket(base.replace('http:', 'ws:') + '/v1/nodes/connect', {
    headers: { authorization: 'Bearer ' + key.token, 'x-oaa-node-id': 'fixture' },
  });
  t.after(async () => {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    peer.terminate();
    await s.cleanup();
  });
  const frames: { type: string; id: string; leaseId: string; index?: number }[] = [];
  peer.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
  await once(peer, 'open');
  peer.send(
    JSON.stringify({
      type: 'hello',
      protocol: 'oaa/1',
      advertisement: {
        nodeId: 'fixture',
        providers: [],
        natives: [],
        capabilities: [],
        warm: [],
        concurrency: 2,
      },
    }),
  );
  const next = async (type: string) => {
    await waitFor(() => frames.some((f) => f.type === type));
    return frames.splice(
      frames.findIndex((f) => f.type === type),
      1,
    )[0]!;
  };
  await next('welcome');
  const executor = s.hub.nodes.get('fixture')!.executor;
  assert.ok(executor instanceof RemoteExecutor);
  const revoke = () =>
    s.hub.applyPolicy({
      nodeId: 'fixture',
      owner: 'owner',
      state: 'revoked',
      actor: 'owner',
      reason: 'fixture',
      updatedAt: Date.now(),
    });
  let events = 0;
  const start = async () => {
    const ctl = new AbortController();
    const work = {
      kind: 'tool',
      binding: { capability: { timeoutMs: 120_000 } },
      context: { owner: 'owner', runId: 'run-fixture' },
    } as Work;
    const result = executor.execute(
      work,
      ctl.signal,
      async () => {
        events++;
      },
      ['fixture'],
    );
    void result.catch(() => {});
    const { id, leaseId } = await next('execute');
    const send = (type: string, extra: object = {}) => {
      const frame = JSON.stringify({ type, id, leaseId, ...extra });
      peer.send(frame);
      return Buffer.byteLength(frame);
    };
    return { result, ctl, send };
  };
  const job = await start();
  const artifacts: (ArtifactPayload & { transferIndex: number })[] = [];
  for (const [index, content] of ['first', 'second'].entries()) {
    const bytes = Buffer.from(content),
      meta = { name: 'item-' + index, bytes: bytes.length, sha256: sha(bytes) };
    job.send('artifact_chunk', { ...meta, index, offset: 0, data: bytes.toString('base64') });
    assert.equal((await next('artifact_ack')).index, index);
    artifacts.push({ ...meta, content: '', transferIndex: index });
  }
  let queued = 0,
    charged = 0;
  const publish = s.store.fileWriter.publish.bind(s.store.fileWriter);
  t.mock.method(s.store.fileWriter, 'publish', (...args: Parameters<typeof publish>) => {
    const r = publish(...args);
    if (r instanceof Promise) {
      queued++;
      charged = args[1];
    }
    return r;
  });
  const lock = () => other.exec('BEGIN IMMEDIATE'),
    unlock = () => other.exec('ROLLBACK');
  const sendResult = () => job.send('result', { result: { value: 'done', artifacts } });
  const counts = () => s.store.prepare('SELECT count(*) AS n FROM files').get()!.n;
  return {
    s,
    base,
    other,
    executor,
    revoke,
    peer,
    frames,
    next,
    start,
    job,
    events: () => events,
    artifacts,
    lock,
    unlock,
    sendResult,
    queued: () => queued,
    charged: () => charged,
    counts,
    dir: path.join(s.store.root, 'files'),
  };
}

test('worker publication: a locked batch yields to HTTP, heartbeats and other RPCs; duplicate frames cannot replay it', async (t) => {
  const h = await wire(t),
    db = h.s.store.db;
  let inserts = 0,
    lost = false;
  db.function('count_write', () => ++inserts);
  db.exec(
    'CREATE TEMP TRIGGER count_write AFTER INSERT ON main.files BEGIN SELECT count_write(); END',
  );
  const exec = db.exec.bind(db);
  t.mock.method(db, 'exec', (sql: string) => {
    exec(sql);
    if (sql === 'COMMIT' && inserts === 2 && !lost) {
      lost = true;
      throw Object.assign(new Error('lost commit reply'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 10,
      });
    }
  });
  h.lock();
  const frameBytes = h.sendResult();
  await waitFor(() => h.queued() === 1);
  assert.equal(h.charged(), frameBytes);
  h.sendResult();
  h.job.send('result', { error: { code: 'work_timeout', message: 'late' } });
  h.job.send('event', { event: { type: 'progress', data: {} } });
  h.job.send('artifact_chunk', {
    name: h.artifacts[0]!.name,
    bytes: 5,
    sha256: h.artifacts[0]!.sha256,
    data: Buffer.from('first').toString('base64'),
    index: 0,
    offset: 0,
  });
  h.peer.send(JSON.stringify({ type: 'heartbeat' }));
  await h.next('heartbeat_ack');
  const other = await h.start();
  other.send('result', { result: { value: 'unrelated' } });
  assert.deepEqual(await other.result, { value: 'unrelated' });
  const health = await fetch(h.base + '/health');
  assert.equal(health.status, 200);
  await health.text();
  assert.equal(h.events(), 0);
  assert.equal(h.counts(), 0);
  assert.equal(h.queued(), 1);
  assert.ok(h.other.isTransaction);
  h.unlock();
  const result = await h.job.result;
  assert.ok('artifacts' in result && result.artifacts);
  assert.equal(inserts, 2);
  assert.equal(lost, true);
  assert.equal(h.counts(), 2);
  for (const a of result.artifacts) {
    const ref = await persistWorkerArtifact(h.s.store, 'owner', 'run-fixture', a, ['fixture']);
    assert.equal(sha(await readFile(path.join(h.dir, ref.id))), a.sha256);
  }
  assert.equal(inserts, 2);
  assert.equal(h.s.driver.calls, 0);
});

for (const [mode, code] of [
  ['cancel', 'cancelled'],
  ['disconnect', 'node_disconnected'],
  ['stale-lease', 'node_disconnected'],
  ['rpc-deadline', 'work_timeout'],
  ['writer-timeout', 'persistence_failed'],
  ['shutdown', 'shutting_down'],
] as const)
  test('worker publication: ' + mode + ' before admission publishes nothing', async (t) => {
    const h = await wire(t);
    if (mode === 'writer-timeout') h.s.store.db.exec('PRAGMA busy_timeout=120');
    h.lock();
    h.sendResult();
    await waitFor(() => h.queued() === 1);
    if (mode === 'cancel') h.job.ctl.abort();
    if (mode === 'disconnect') h.executor.disconnect();
    if (mode === 'stale-lease') h.executor.lastSeen -= 120_000;
    if (mode === 'rpc-deadline') {
      const now = performance.now.bind(performance);
      t.mock.method(performance, 'now', () => now() + 300_000);
    }
    if (mode === 'shutdown') h.s.store.provisionalInputs.stopAccepting();
    await assert.rejects(
      h.job.result,
      (e) => e instanceof ReceivedResultFault && e.code === code && e.uncertain,
    );
    await waitFor(async () => (await readdir(h.dir)).length === 0);
    assert.equal(h.counts(), 0);
    assert.ok(h.other.isTransaction);
    h.unlock();
    if (mode !== 'disconnect') {
      h.sendResult();
      h.peer.send(JSON.stringify({ type: 'heartbeat' }));
      await h.next('heartbeat_ack');
      assert.equal(h.frames.filter((f) => f.type === 'cancel').length, 0);
      assert.equal(h.queued(), 1);
      assert.equal(h.counts(), 0);
    }
  });

test('shutdown retains the store until a revoked peer has released its unpublished blobs', async (t) => {
  const h = await wire(t),
    entered = Promise.withResolvers<void>(),
    allow = Promise.withResolvers<void>(),
    stopping = Promise.withResolvers<void>();
  const original = ArtifactPublication.prototype.discard;
  t.mock.method(
    ArtifactPublication.prototype,
    'discard',
    async function (this: ArtifactPublication, ...args: Parameters<typeof original>) {
      entered.resolve();
      await allow.promise;
      return original.apply(this, args);
    },
  );
  const close = h.s.hub.close.bind(h.s.hub);
  let returned = false,
    closing: Promise<void> | undefined;
  t.mock.method(h.s.hub, 'close', async () => {
    stopping.resolve();
    await close();
    returned = true;
  });
  try {
    h.lock();
    h.sendResult();
    await waitFor(() => h.queued() === 1);
    h.revoke();
    await assert.rejects(h.job.result, { code: 'node_disconnected', uncertain: true });
    await entered.promise;
    assert.ok(!h.s.hub.nodes.has('fixture'));
    h.unlock();
    closing = h.s.app.close();
    await stopping.promise;
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      returned,
      false,
      'revocation releases scheduling authority, not ownership of pending blob cleanup',
    );
    allow.resolve();
    await closing;
    assert.deepEqual(await readdir(h.dir), []);
  } finally {
    allow.resolve();
    await closing;
  }
});

test('local buffered and file-backed worker outputs abandon only their own staging under contention', async (t) => {
  const s = await setup(),
    db = s.store.db,
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite')),
    dir = path.join(s.store.root, 'files');
  const data = Buffer.from('verified'),
    source = path.join(s.store.root, 'source');
  await writeFile(source, data);
  try {
    const keep = await s.store.addFile('owner', 'kept', data, undefined, 'run');
    const original = s.store.fileWriter.publish.bind(s.store.fileWriter);
    let queued = 0;
    t.mock.method(s.store.fileWriter, 'publish', (...args: Parameters<typeof original>) => {
      const p = original(...args);
      if (p instanceof Promise) queued++;
      return p;
    });
    other.exec('BEGIN IMMEDIATE');
    // Filling one owner's upload slots does not turn an existing worker result into an upload.
    const uploads = Array.from({ length: 8 }, () =>
      s.store.fileWriter.run('owner', 1, undefined, () => {}),
    );
    await assert.rejects(
      s.store.fileWriter.run('owner', 1, undefined, () => {}),
      { code: 'upload_busy' },
    );
    const ctl = new AbortController();
    const writes = [undefined, source].map((localPath) =>
      persistWorkerArtifact(
        s.store,
        'owner',
        'run',
        {
          name: 'out',
          content: localPath ? '' : data.toString('base64'),
          sha256: sha(data),
          localPath,
        },
        undefined,
        ctl.signal,
      ),
    );
    const cancelled = writes.map((p) => assert.rejects(p, { code: 'cancelled' }));
    await waitFor(() => queued === 2);
    ctl.abort();
    await Promise.all(cancelled);
    assert.deepEqual(await readdir(dir), [keep.id]);
    assert.deepEqual(await readFile(source), data);
    assert.equal(db.prepare('SELECT count(*) AS n FROM files').get()!.n, 1);
    other.exec('ROLLBACK');
    await Promise.all(uploads);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    await s.cleanup();
  }
});

for (const terminal of [true, false])
  test(
    'read tool disconnect: retry only before the terminal frame (received=' + terminal + ')',
    async (t) => {
      const model = new FixtureModel((_agent, messages) =>
          messages.some((m) => m.role === 'tool')
            ? { text: 'done' }
            : {
                calls: [{ id: 'a', name: 'list_files', arguments: {} }],
              },
        ),
        s = await setup(model);
      try {
        s.store.publish('owner', makeBundle(agent({ tools: [builtin('list_files')] })));
        const original = s.runtime.execute.bind(s.runtime);
        let calls = 0;
        t.mock.method(s.runtime, 'execute', (...args: Parameters<typeof original>) => {
          if (args[0].kind === 'tool') {
            calls++;
            if (calls === 1) {
              const fault = new Fault('node_disconnected', 'Worker connection closed.', 503);
              throw terminal ? new ReceivedResultFault(fault) : fault;
            }
          }
          return original(...args);
        });
        const response = await s.request('POST', '/v1/responses', {
          model: 'agent/test',
          input: 'fixture',
        });
        assert.equal(calls, terminal ? 1 : 2);
        const body = response.json();
        if (terminal) {
          assert.equal(body.incomplete_details.reason, 'effect_outcome_unknown');
          assert.ok(
            s.store
              .steps(body.id)
              .some((step) => step.status === 'uncertain' && step.error === 'node_disconnected'),
          );
        } else assert.equal(body.status, 'completed');
      } finally {
        await s.cleanup();
      }
    },
  );
