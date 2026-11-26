import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sleep } from '../src/core/util.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { createGateway } from '../src/gateway/server.js';
import { makeBundle } from '../src/lang/bundle.js';
import { startupRunIds } from '../src/store/recovery-candidates.js';
import { agent, FixtureModel, setup, waitFor } from './helpers.js';

test('startup ID pages preserve exact row order across writes and a fixed ceiling', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE runs(id TEXT PRIMARY KEY,status TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO runs(rowid,id,status) VALUES(?,?,?)');
    const minimum = -(2n ** 63n);
    const large = 2n ** 53n + 1n;
    const update = db.prepare("UPDATE runs SET status='interrupted' WHERE id=?");
    insert.setReadBigInts(true);
    update.setReadBigInts(true);
    insert.run(minimum, 'signed first', 'queued');
    insert.run(0n, 'not a candidate', 'completed');
    const more = Array.from({ length: 140 }, (_, i) => 'run-' + i);
    for (const [i, id] of more.entries()) insert.run(large + BigInt(i), id, 'queued');
    const visited = [];
    for (const id of startupRunIds(db, ['queued'])) {
      visited.push(id);
      update.run(id);
      if (visited.length === 1) insert.run(large + 140n, 'new run', 'queued');
    }
    assert.deepEqual(visited, ['signed first', ...more]);
    assert.deepEqual([...startupRunIds(db, ['queued'])], ['new run']);
  } finally {
    db.close();
  }
});

test('restart quarantines unreadable and mismatched snapshots without blocking valid queued runs', async () => {
  const s = await setup(
    new FixtureModel(async (_agent, _messages, signal) => {
      await sleep(30_000, signal);
      return { text: 'not emitted' };
    }),
    { maxActiveRuns: 1 },
  );
  let next: Awaited<ReturnType<typeof createGateway>> | undefined;
  try {
    s.store.publish('owner', makeBundle(agent()));
    const submit = async (input: string) => {
      const response = await s.request('POST', '/v1/responses', {
        model: 'agent/test',
        input,
        background: true,
      });
      assert.equal(response.statusCode, 200, response.body);
      return String(response.json().id);
    };
    const active = await submit('damaged active');
    await waitFor(() => s.driver.calls === 1);
    const first = await submit('valid first');
    const damaged = await submit('damaged JSON');
    const wrongOwner = await submit('damaged authority');
    const wrongSubject = await submit('damaged subject');
    const wrongOutput = await submit('damaged projection');
    const last = await submit('valid last');
    const broken = [active, damaged, wrongOwner, wrongSubject, wrongOutput];
    await s.app.close();

    const file = path.join(s.config.dataDir, 'state.sqlite');
    const db = new DatabaseSync(file);
    let before: unknown[];
    const rawEvidence = (db: DatabaseSync) =>
      broken.map((id) => ({
        run: db.prepare('SELECT status,payload FROM runs WHERE id=?').get(id),
        output: db.prepare('SELECT payload FROM run_output_baselines WHERE run_id=?').get(id),
        events: db.prepare('SELECT id,type,payload FROM events WHERE run_id=? ORDER BY id').all(id),
      }));
    try {
      db.prepare("UPDATE runs SET status='in_progress',payload=? WHERE id=?").run('{', active);
      db.prepare('UPDATE runs SET payload=? WHERE id=?').run('{', damaged);
      db.prepare(
        "UPDATE runs SET payload=json_set(payload,'$.owner','wrong owner') WHERE id=?",
      ).run(wrongOwner);
      db.prepare("UPDATE runs SET subject='unrelated caller' WHERE id=?").run(wrongSubject);
      db.prepare('UPDATE run_output_baselines SET payload=? WHERE run_id=?').run('{}', wrongOutput);
      before = rawEvidence(db);
    } finally {
      db.close();
    }

    const calls: string[] = [];
    const model = new FixtureModel((_a, messages) => {
      calls.push(messages.at(-1)!.content);
      return { text: 'done' };
    });
    next = await createGateway(
      s.config,
      new WorkerRuntime(s.config.localWorker!, new Map(), new Map([['fixture', model]])),
    );
    await next.app.ready();
    assert.ok(next.store.terminalPublications.issue(active));
    next.kernel.start();
    assert.equal((await next.kernel.wait(first)).status, 'completed');
    assert.equal((await next.kernel.wait(last)).status, 'completed');
    assert.deepEqual(calls, ['valid first', 'valid last']);
    assert.ok(broken.every((id) => next!.store.terminalPublications.issue(id)));
    assert.deepEqual(rawEvidence(next.store.db), before);
    assert.equal(next.kernel.stats().queued, 0);
    assert.equal(next.kernel.stats().breaches, 0);
  } finally {
    await next?.app.close();
    await s.cleanup();
  }
});
