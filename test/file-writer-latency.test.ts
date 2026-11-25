import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Fault, checkAbort } from '../src/core/util.js';
import { FileWriter } from '../src/store/file-writer.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'oaa-writer-cadence-'));
  const file = path.join(dir, 'fixture.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE writes (label TEXT)');
  const blocker = new DatabaseSync(file);
  const writer = new FileWriter(db);
  blocker.exec('BEGIN IMMEDIATE');
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  const exec = db.exec.bind(db);
  const attempts: number[] = [];
  t.mock.method(db, 'exec', (sql: string) => {
    if (sql === 'BEGIN IMMEDIATE') attempts.push(now);
    exec(sql);
  });
  const insert = db.prepare('INSERT INTO writes(label) VALUES (?)');
  function watch<T>(wait: Promise<T>): Promise<T> {
    void wait.catch(() => {});
    return wait;
  }
  const ordinary = (owner: string, label: string) =>
    watch(writer.run(owner, 1, undefined, () => insert.run(label)));
  const prompt = (owner: string, label: string, signal?: AbortSignal, until?: number) => {
    const guard = Object.assign(
      () => {
        if (signal) checkAbort(signal);
      },
      {
        onDisconnect(notify: () => void) {
          signal?.addEventListener('abort', notify, { once: true });
          return () => signal?.removeEventListener('abort', notify);
        },
      },
    );
    return watch(
      Promise.resolve(
        writer.prepare(
          owner,
          guard,
          () => {
            insert.run(label);
            db.exec('COMMIT');
            return undefined;
          },
          { promptProbe: true, until },
        ),
      ),
    );
  };
  t.after(() => {
    writer.close();
    if (blocker.isTransaction) blocker.exec('ROLLBACK');
    blocker.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    ordinary,
    prompt,
    writer,
    attempts,
    before(...targets: number[]) {
      for (const target of targets) {
        const elapsed = target - now;
        now = target;
        t.mock.timers.tick(elapsed);
      }
    },
    lock: () => blocker.exec('BEGIN IMMEDIATE'),
    release: () => blocker.exec('COMMIT'),
    writes: () =>
      db
        .prepare('SELECT label FROM writes ORDER BY rowid')
        .all()
        .map((row) => row.label),
    timeout: () => db.prepare('PRAGMA busy_timeout').get()!.timeout,
  };
}

test('a receipt advances an existing writer timer without moving ahead of other owners', async (t) => {
  const f = fixture(t);
  const a = f.ordinary('A', 'A1');
  const a2 = f.ordinary('A', 'A2');
  const b = f.ordinary('B', 'B1');
  f.before(10, 30, 70);
  assert.deepEqual(f.attempts, [0, 10, 30, 70]);
  const receipt = f.prompt('C', 'receipt');
  f.before(80);
  f.release();
  f.before(94);
  assert.deepEqual(f.writes(), []);
  f.before(95); // ordinary backoff would have waited until 150
  assert.deepEqual(f.writes(), ['A1', 'B1', 'receipt', 'A2']);
  await Promise.all([a, a2, b, receipt]);
  assert.equal(f.timeout(), 5000);
});

test('sustained SQLite contention gets one prompt probe window, not one per arriving receipt', async (t) => {
  const f = fixture(t);
  const first = f.prompt('A', 'first');
  f.before(10, 30, 55, 80, 105, 130, 155, 180, 205, 230);
  const burst = [0, 10, 30, 55, 80, 105, 130, 155, 180, 205, 230];
  assert.deepEqual(f.attempts, burst);
  f.before(260);
  const late = f.prompt('B', 'late');
  f.before(270);
  f.release();
  f.before(329);
  assert.deepEqual(f.attempts, burst);
  assert.deepEqual(f.writes(), []);
  f.before(330);
  await Promise.all([first, late]);
  assert.deepEqual(f.writes(), ['first', 'late']);
  f.lock();
  const next = f.prompt('A', 'next');
  f.before(340, 360, 370);
  f.release();
  f.before(385);
  assert.deepEqual(f.writes(), ['first', 'late', 'next']);
  await next;
});

for (const [stop, code] of [
  ['cancel', 'cancelled'],
  ['expiry', 'persistence_failed'],
  ['shutdown', 'shutting_down'],
] as const) {
  test(`a receipt removed by ${stop} cannot accelerate the remaining queue`, async (t) => {
    const f = fixture(t);
    const upload = f.ordinary('A', 'upload');
    f.before(10, 30, 70);
    const controller = new AbortController();
    const receipt = f.prompt(
      'B',
      'not written',
      controller.signal,
      stop === 'expiry' ? 78 : undefined,
    );
    const rejected = assert.rejects(
      receipt,
      (error) => error instanceof Fault && error.code === code,
    );
    f.before(75);
    if (stop === 'cancel') controller.abort();
    if (stop === 'shutdown') f.writer.stopCheckpoints();
    f.before(78);
    await rejected;
    f.before(80);
    f.release();
    f.before(95, 149);
    assert.deepEqual(f.attempts, [0, 10, 30, 70]);
    assert.deepEqual(f.writes(), []);
    f.before(150);
    await upload;
    assert.deepEqual(f.writes(), ['upload']);
  });
}
