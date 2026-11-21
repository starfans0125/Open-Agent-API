import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../src/store/store.js';
import { IncomingArtifacts } from '../src/fabric/artifact-transfer.js';
import { sha } from '../src/core/util.js';
import {
  persistWorkerArtifact,
  stageArtifact,
  storeArtifactStreamOrPath,
} from '../src/store/large-artifacts.js';
import { agent, setup } from './helpers.js';
import { makeBundle } from '../src/lang/bundle.js';

const lost = () =>
  Object.assign(new Error('fixture: lost SQLite acknowledgement'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });
async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oaa-artifact-commit-')),
    s = new Store(root);
  t.after(async () => {
    s.close();
    await rm(root, { recursive: true, force: true });
  });
  return s;
}
async function stagePair(s: Store, runId: string) {
  const transfer = new IncomingArtifacts(s, 'owner', runId, ['local']);
  const artifacts = [];
  for (const [index, content] of ['first result', 'second result'].entries()) {
    const b = Buffer.from(content),
      name = 'item-' + index,
      sha256 = sha(b);
    await transfer.accept({
      type: 'artifact_chunk',
      id: 'rpc',
      leaseId: 'lease',
      index,
      offset: 0,
      name,
      bytes: b.length,
      sha256,
      data: b.toString('base64'),
    });
    artifacts.push({ name, sha256, bytes: b.length, content: '', transferIndex: index });
  }
  return { transfer, artifacts };
}
for (const mode of ['committed', 'absent', 'unreadable', 'partial', 'mismatch'] as const)
  test(
    'artifact publication: lost outer release across a verified batch (' + mode + ')',
    async (t) => {
      const s = await setup();
      try {
        s.store.publish('owner', makeBundle(agent()));
        const run = (
          await s.request('POST', '/v1/responses', {
            model: 'agent/test',
            input: 'artifact fixture',
          })
        ).json();
        assert.ok(run.id);
        const { transfer, artifacts } = await stagePair(s.store, run.id),
          db = s.store.db,
          exec = db.exec.bind(db),
          prepare = s.store.prepare.bind(s.store);
        let attempts = 0,
          ended = false;
        db.function('count_artifact_insert', () => {
          attempts++;
          return 0;
        });
        db.exec(
          'CREATE TEMP TRIGGER count_artifact AFTER INSERT ON main.files BEGIN SELECT count_artifact_insert(); END',
        );
        t.mock.method(db, 'exec', (sql: string) => {
          if (!ended && sql === 'RELEASE oaa_change') {
            exec(mode === 'absent' ? 'ROLLBACK' : sql);
            ended = true;
            if (mode === 'partial')
              exec(`DELETE FROM files WHERE json_extract(payload,'$.name')='item-0'`);
            if (mode === 'mismatch')
              exec(
                `UPDATE files SET subject='different' WHERE json_extract(payload,'$.name')='item-0'`,
              );
            throw lost();
          }
          return exec(sql);
        });
        t.mock.method(s.store, 'prepare', (sql: string) => {
          if (
            mode === 'unreadable' &&
            ended &&
            sql.startsWith('SELECT id,owner,subject,payload FROM files')
          )
            throw lost();
          return prepare(sql);
        });
        if (mode === 'committed') transfer.finish({ artifacts });
        else
          assert.throws(() => transfer.finish({ artifacts }), {
            code: mode === 'absent' ? 'persistence_failed' : 'artifact_commit_unconfirmed',
            uncertain: true,
          });
        assert.equal(attempts, 2);
        assert.ok(ended);
        assert.equal(db.isTransaction, false);
        await transfer.discard();
        await transfer.discard();
        const dir = path.join(s.store.root, 'files'),
          blobs = await readdir(dir),
          state = prepare('SELECT id,payload FROM files ORDER BY rowid').all();
        assert.equal(state.length, mode === 'absent' ? 0 : mode === 'partial' ? 1 : 2);
        assert.equal(blobs.length, mode === 'absent' ? 0 : 2);
        if (blobs.length)
          assert.deepEqual(
            (await Promise.all(blobs.map((id) => readFile(path.join(dir, id), 'utf8')))).sort(),
            ['first result', 'second result'],
          );
        if (mode === 'committed') {
          for (const [i, payload] of artifacts.entries()) {
            const ref = await persistWorkerArtifact(s.store, 'owner', run.id, payload, ['local']);
            assert.equal(ref.id, state[i]!.id);
            const downloaded = await s.request('GET', '/v1/files/' + ref.id + '/content');
            assert.equal(downloaded.statusCode, 200);
            assert.equal(sha(downloaded.rawPayload), payload.sha256);
          }
        } else {
          for (const payload of artifacts)
            await assert.rejects(
              persistWorkerArtifact(s.store, 'owner', run.id, payload, ['local']),
              { code: 'artifact_integrity' },
            );
        }
      } finally {
        await s.cleanup();
      }
    },
  );
for (const trigger of [
  `BEFORE INSERT ON files WHEN json_extract(NEW.payload,'$.name')='item-1' BEGIN SELECT RAISE(IGNORE); END`,
  `AFTER INSERT ON files WHEN json_extract(NEW.payload,'$.name')='item-1' BEGIN UPDATE files SET payload='{}' WHERE id<>NEW.id; END`,
])
  test(
    'artifact publication: a skipped or altered member rolls back the group (' +
      trigger.split(' ')[0] +
      ')',
    async (t) => {
      const s = await fixture(t),
        { transfer, artifacts } = await stagePair(s, 'run-fixture');
      s.db.exec('CREATE TEMP TRIGGER interfere ' + trigger);
      assert.throws(() => transfer.finish({ artifacts }), { code: 'persistence_failed' });
      await transfer.discard();
      assert.deepEqual(await readdir(path.join(s.root, 'files')), []);
      assert.equal(s.prepare('SELECT count(*) AS n FROM files').get()!.n, 0);
    },
  );
test('artifact publication: cleanup owns only the original private blob, not a replacement or a committed file', async (t) => {
  const s = await fixture(t),
    stage = () => stageArtifact(s, { owner: 'o', name: 'out', bytes: Buffer.from('private') });
  const first = await stage(),
    p = path.join(s.root, 'files', first.record.id);
  await rename(p, p + '.original');
  await writeFile(p, 'foreign', { flag: 'wx' });
  await first.discard();
  assert.equal(await readFile(p, 'utf8'), 'foreign');
  const second = await stage();
  s.db.exec('BEGIN IMMEDIATE');
  assert.throws(() => second.commit(), { code: 'persistence_failed' });
  assert.ok(s.db.isTransaction);
  s.db.exec('ROLLBACK');
  second.commit();
  await second.discard();
  assert.equal(await readFile(path.join(s.root, 'files', second.record.id), 'utf8'), 'private');
});
test('artifact publication: buffered and path-based outputs use the same proof without replay', async (t) => {
  const s = await fixture(t),
    src = path.join(s.root, 'source');
  await writeFile(src, 'verified');
  const exec = s.db.exec.bind(s.db);
  let acks = 0;
  t.mock.method(s.db, 'exec', (sql: string) => {
    exec(sql);
    if (sql === 'RELEASE oaa_change') {
      acks++;
      throw lost();
    }
  });
  const a = await s.addFile('o', 'small', Buffer.from('small'), undefined, 'run');
  const b = await storeArtifactStreamOrPath(s, {
    owner: 'o',
    runId: 'run',
    name: 'stream',
    sourcePath: src,
    expectedSha256: sha('verified'),
  });
  assert.equal(acks, 2);
  assert.equal(s.prepare('SELECT count(*) AS n FROM files').get()!.n, 2);
  for (const f of [a, b])
    assert.equal(sha(await readFile(path.join(s.root, 'files', f.id))), f.sha256);
});
