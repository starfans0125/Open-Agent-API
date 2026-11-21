import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Fault } from '../src/core/util.js';
import { UploadWriter } from '../src/store/upload-writer.js';
import { tryBeginWrite } from '../src/store/write-lock.js';
import { setup, secondToken, token, waitFor } from './helpers.js';

async function writer(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oaa-upload-writer-')),
    file = path.join(root, 'test.sqlite');
  const db = new DatabaseSync(file),
    other = new DatabaseSync(file),
    w = new UploadWriter(db);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE writes(name TEXT)');
  t.after(async () => {
    w.close();
    other.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const put = (name: string) => db.prepare('INSERT INTO writes VALUES(?)').run(name);
  return {
    w,
    db,
    other,
    put,
    values: () =>
      db
        .prepare('SELECT name FROM writes ORDER BY rowid')
        .all()
        .map((r) => r.name),
  };
}

test('upload writer: one lock probe for a burst, owner rotation, FIFO, and no barging after unlock', async (t) => {
  const { w, db, other, put, values } = await writer(t);
  const exec = db.exec.bind(db);
  let begins = 0;
  t.mock.method(db, 'exec', (sql: string) => {
    if (sql === 'BEGIN IMMEDIATE') begins++;
    return exec(sql);
  });
  other.exec('BEGIN IMMEDIATE');
  const a = Array.from({ length: 8 }, (_, i) => w.run('a', 1, undefined, () => put('a' + i)));
  const b = w.run('b', 1, undefined, () => put('b'));
  assert.equal(begins, 1);
  const overflow = assert.rejects(
    w.run('a', 1, undefined, () => put('full')),
    { code: 'upload_busy' },
  );
  other.exec('ROLLBACK');
  const c = w.run('c', 1, undefined, () => put('c'));
  assert.deepEqual(values(), []);
  assert.equal(begins, 1);
  await Promise.all([...a, b, c, overflow]);
  assert.deepEqual(values(), ['a0', 'b', 'c', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']);
  assert.equal(db.prepare('PRAGMA busy_timeout').get()!.timeout, 5000);
});

test('upload writer: disconnect immediately returns the slot, close rejects the queue, and neither executes work', async (t) => {
  const { w, other, put, values } = await writer(t);
  other.exec('BEGIN IMMEDIATE');
  const controller = new AbortController();
  let listeners = 0;
  const guard = Object.assign(
    () => {
      if (controller.signal.aborted) throw new Fault('request_cancelled', 'Disconnected', 499);
    },
    {
      onDisconnect(fn: () => void) {
        listeners++;
        controller.signal.addEventListener('abort', fn);
        return () => {
          listeners--;
          controller.signal.removeEventListener('abort', fn);
        };
      },
    },
  );
  const cancelled = assert.rejects(
    w.run('a', 1, guard, () => put('abandoned')),
    { code: 'request_cancelled' },
  );
  const hold = () =>
    assert.rejects(
      w.run('a', 1, undefined, () => put('closed')),
      { code: 'shutting_down' },
    );
  const peers = Array.from({ length: 7 }, hold);
  assert.equal(listeners, 1);
  controller.abort();
  assert.equal(listeners, 0);
  const replacement = hold();
  w.close();
  w.close();
  await Promise.all([...peers, cancelled, replacement]);
  assert.deepEqual(values(), []);
});

test('artifact admission counts retained result bytes separately; one large local buffer can still make progress', async (t) => {
  const { w, db, other, put, values } = await writer(t),
    mib = 1024 ** 2;
  const publish = async (owner: string, bytes: number, name: string) =>
    w.publish(owner, bytes, undefined, () => {
      put(name);
      db.exec('COMMIT');
    });
  other.exec('BEGIN IMMEDIATE');
  const first = publish('a', 24 * mib, 'a');
  await assert.rejects(publish('a', 9 * mib, 'owner-overflow'), {
    code: 'persistence_failed',
    uncertain: true,
  });
  const second = publish('b', 24 * mib, 'b'),
    third = publish('c', 16 * mib, 'c');
  await assert.rejects(publish('d', 1, 'global-overflow'), { code: 'persistence_failed' });
  other.exec('ROLLBACK');
  await Promise.all([first, second, third]);
  other.exec('BEGIN IMMEDIATE');
  const large = publish('a', 80 * mib, 'large');
  await assert.rejects(publish('b', 1, 'overflow'), { code: 'persistence_failed' });
  other.exec('ROLLBACK');
  await large;
  assert.deepEqual(values(), ['a', 'b', 'c', 'large']);
});

test('upload writer: individual shorter deadlines and revoked non-head waiters expire under a live lock', async (t) => {
  const { w, db, other, put, values } = await writer(t);
  other.exec('BEGIN IMMEDIATE');
  const long = w.run('long', 1, undefined, () => put('long'));
  let valid = true;
  const revoked = assert.rejects(
    w.run(
      'other',
      1,
      () => {
        if (!valid) throw new Error('revoked');
      },
      () => put('revoked'),
    ),
    /revoked/,
  );
  db.exec('PRAGMA busy_timeout=25');
  const short = assert.rejects(
    w.run('short', 1, undefined, () => put('short')),
    { code: 'upload_busy' },
  );
  valid = false;
  await Promise.all([short, revoked]);
  assert.deepEqual(values(), []);
  other.exec('ROLLBACK');
  await long;
  assert.deepEqual(values(), ['long']);
  assert.equal(db.prepare('PRAGMA busy_timeout').get()!.timeout, 25);
});

test('upload writer: a BUSY from admitted work is rolled back, never replayed', async (t) => {
  const { w, db, other, put, values } = await writer(t);
  const error = Object.assign(new Error('unavailable during work'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 5,
  });
  let calls = 0;
  other.exec('BEGIN IMMEDIATE');
  const failed = assert.rejects(
    w.run('a', 1, undefined, () => {
      calls++;
      put('wrong');
      throw error;
    }),
    (e) => e === error,
  );
  const next = w.run('b', 1, undefined, () => put('next'));
  other.exec('ROLLBACK');
  await Promise.all([failed, next]);
  assert.equal(calls, 1);
  assert.deepEqual(values(), ['next']);
  assert.equal(db.isTransaction, false);
});

for (const phase of ['BEGIN IMMEDIATE', 'PRAGMA busy_timeout=5000'])
  test(
    'writer acquisition: lost acknowledgement on ' +
      phase +
      ' does not leave the connection locked',
    async (t) => {
      const { db, other } = await writer(t),
        exec = db.exec.bind(db);
      let armed = true;
      t.mock.method(db, 'exec', (sql: string) => {
        exec(sql);
        if (armed && sql === phase) {
          armed = false;
          throw new Error('lost');
        }
      });
      assert.throws(() => tryBeginWrite(db, 5000), /lost/);
      assert.equal(db.isTransaction, false);
      assert.equal(db.prepare('PRAGMA busy_timeout').get()!.timeout, 5000);
      other.exec('BEGIN IMMEDIATE; ROLLBACK');
      db.exec('BEGIN IMMEDIATE');
      assert.throws(() => tryBeginWrite(db, 5000));
      assert.ok(db.isTransaction);
      db.exec('ROLLBACK');
    },
  );

test('HTTP file writers: another owner gets the second reservation ahead of the first owner backlog', async (t) => {
  const s = await setup(),
    base = await s.listen(),
    db = s.store.db,
    other = new DatabaseSync(path.join(s.config.dataDir, 'state.sqlite'));
  const order: string[] = [];
  db.function('observe_owner', (owner) => {
    order.push(String(owner));
    return 0;
  });
  db.exec(
    'CREATE TEMP TRIGGER observe AFTER INSERT ON main.oaa_inline_inputs BEGIN SELECT observe_owner(NEW.owner); END',
  );
  let queued = 0;
  const original = UploadWriter.prototype.run;
  t.mock.method(
    UploadWriter.prototype,
    'run',
    function (this: UploadWriter, ...args: Parameters<typeof original>) {
      const p = original.apply(this, args);
      queued++;
      return p;
    },
  );
  const upload = (filename: string, who: string) =>
    fetch(base + '/v1/files', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + who, 'content-type': 'application/json' },
      body: JSON.stringify({ filename, content: filename }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    other.exec('BEGIN IMMEDIATE');
    const busy = Array.from({ length: 8 }, (_, i) => upload('busy' + i, token));
    await waitFor(() => queued === 8);
    const quiet = upload('quiet', secondToken);
    await waitFor(() => queued === 9);
    const health = await fetch(base + '/health');
    assert.equal(health.status, 200);
    await health.text();
    other.exec('ROLLBACK');
    const result = await Promise.all([...busy, quiet]);
    for (const r of result) assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(order, ['owner', 'second', ...Array(7).fill('owner')]);
    assert.equal((await readdir(path.join(s.store.root, 'files'))).length, 9);
    assert.equal(db.prepare('SELECT count(*) AS n FROM oaa_inline_inputs').get()!.n, 0);
    assert.equal(s.driver.calls, 0);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    await s.cleanup();
  }
});
