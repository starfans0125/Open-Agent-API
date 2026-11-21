import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Fault, sha } from '../src/core/util.js';
import { stageImage, stagingCopy } from '../src/gateway/image-staging.js';
import { UploadWaitBudget, UploadWriter } from '../src/store/upload-writer.js';
import { setup, waitFor } from './helpers.js';

function caller() {
  const ctl = new AbortController(),
    signal = ctl.signal,
    held: string[] = [];
  const guard = Object.assign(
    () => {
      if (signal.aborted) throw new Fault('request_cancelled', 'Disconnected', 499);
    },
    {
      onDisconnect(fn: () => void) {
        signal.addEventListener('abort', fn);
        return () => signal.removeEventListener('abort', fn);
      },
    },
  );
  return { guard, held, abort: () => ctl.abort() };
}
const bytes = Buffer.from('shared materialization'),
  digest = sha(bytes);
const join = (s: Awaited<ReturnType<typeof setup>>, c: ReturnType<typeof caller>) =>
  stageImage(
    s.store,
    'owner',
    'subject',
    digest,
    'image',
    bytes,
    { kind: 'inline', guard: c.guard },
    c.held,
  );

test('shared image: the last disconnect releases its queued writer before the next probe', async (t) => {
  const s = await setup(),
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  const take = UploadWaitBudget.prototype.take;
  let waiting = 0;
  t.mock.method(
    UploadWaitBudget.prototype,
    'take',
    function (this: UploadWaitBudget, owner: string, n: number) {
      const release = take.call(this, owner, n);
      waiting++;
      return () => {
        waiting--;
        return release();
      };
    },
  );
  try {
    other.exec('BEGIN IMMEDIATE');
    const only = caller(),
      cancelled = assert.rejects(join(s, only), { code: 'request_cancelled' });
    await waitFor(() => waiting === 1);
    only.abort();
    assert.equal(waiting, 0);
    assert.equal(stagingCopy(s.store, 'owner', 'subject', digest), false);
    await cancelled;
    await waitFor(async () => (await readdir(path.join(s.store.root, 'files'))).length === 0);
    assert.equal(s.store.prepare('SELECT count(*) AS n FROM files').get()!.n, 0);
    assert.equal(s.store.prepare('SELECT count(*) AS n FROM oaa_inline_inputs').get()!.n, 0);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    await s.cleanup();
  }
});

test('shared image: disconnected followers immediately give back their places without cancelling an active caller', async (t) => {
  const s = await setup(),
    db = s.store.db,
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  let starts = 0;
  const original = UploadWriter.prototype.run;
  t.mock.method(
    UploadWriter.prototype,
    'run',
    function (this: UploadWriter, ...args: Parameters<typeof original>) {
      const p = original.apply(this, args);
      starts++;
      return p;
    },
  );
  try {
    other.exec('BEGIN IMMEDIATE');
    const leader = caller(),
      first = join(s, leader);
    await waitFor(() => starts === 1);
    const peers = Array.from({ length: 7 }, caller),
      pending = peers.map((p) => join(s, p));
    const leaving = caller(),
      cancelled = assert.rejects(join(s, leaving), { code: 'request_cancelled' });
    await assert.rejects(join(s, caller()), { code: 'upload_busy' });
    leaving.abort();
    const replacement = caller(),
      last = join(s, replacement);
    await cancelled;
    assert.ok(stagingCopy(s.store, 'owner', 'subject', digest));
    assert.equal(leaving.held.length, 0);
    assert.equal(starts, 1);
    other.exec('ROLLBACK');
    const ids = await Promise.all([first, ...pending, last]);
    assert.equal(new Set(ids).size, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM files').get()!.n, 1);
    assert.equal(starts, 2);
    for (const c of [leader, ...peers, replacement]) {
      assert.deepEqual(c.held, [ids[0]]);
      await s.store.provisionalInputs.release(c.held);
    }
    await waitFor(async () => (await readdir(path.join(s.store.root, 'files'))).length === 0);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    await s.cleanup();
  }
});

test('shared image: the last departure after publication retires only that file, not a fresh flight for the same image', async (t) => {
  const s = await setup(),
    published = Promise.withResolvers<void>(),
    notify = Promise.withResolvers<void>(),
    second = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const add = s.store.addFile.bind(s.store);
  let n = 0;
  t.mock.method(s.store, 'addFile', async (...args: Parameters<typeof add>) => {
    const index = ++n,
      file = await add(...args);
    if (index === 1) {
      published.resolve();
      await notify.promise;
    } else {
      second.resolve();
      await finish.promise;
    }
    return file;
  });
  try {
    const departing = caller(),
      old = assert.rejects(join(s, departing), { code: 'request_cancelled' });
    await published.promise;
    departing.abort();
    assert.equal(stagingCopy(s.store, 'owner', 'subject', digest), false);
    const fresh = caller(),
      next = join(s, fresh);
    await second.promise;
    notify.resolve();
    await old;
    await waitFor(() => s.store.prepare('SELECT count(*) AS n FROM files').get()!.n === 1);
    assert.ok(stagingCopy(s.store, 'owner', 'subject', digest));
    assert.deepEqual(departing.held, []);
    const peer = caller(),
      same = join(s, peer);
    finish.resolve();
    const [one, two] = await Promise.all([next, same]);
    assert.equal(one, two);
    assert.equal(n, 2);
    assert.deepEqual(fresh.held, [one]);
    assert.deepEqual(peer.held, [one]);
    await s.store.provisionalInputs.release(fresh.held);
    await s.store.provisionalInputs.release(peer.held);
    await waitFor(async () => (await readdir(path.join(s.store.root, 'files'))).length === 0);
  } finally {
    notify.resolve();
    finish.resolve();
    await s.cleanup();
  }
});
