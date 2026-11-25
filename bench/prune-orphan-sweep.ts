import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pruneChannel } from '../src/store/prune-profile.js';
import { prune } from '../src/store/retention.js';
import { Store } from '../src/store/store.js';

const { values } = parseArgs({
  options: {
    files: { type: 'string', default: '16384' },
    trials: { type: 'string', default: '3' },
  },
});
const files = Number(values.files);
const trials = Number(values.trials);
assert.ok(Number.isInteger(files) && files > 0 && files <= 65_536);
assert.ok(Number.isInteger(trials) && trials > 0 && trials <= 10);
const gc = global.gc;
assert.ok(gc, 'Run with node --expose-gc');
const name = (index: number) => 'file_' + index.toString(16).padStart(32, '0');

async function trial() {
  const root = await mkdtemp(path.join(tmpdir(), 'oaa-orphan-sweep-'));
  let store: Store | undefined;
  let sweepMs: number | undefined;
  const profile = (value: unknown) => {
    sweepMs = (value as { phase_ms: { sweep: number } }).phase_ms.sweep;
  };
  try {
    store = new Store(root);
    const db = store.db;
    const dir = path.join(root, 'files');
    await mkdir(dir, { recursive: true });
    const now = Date.now();
    const payload = JSON.stringify({ createdAt: now, bytes: 0 });
    const insert = db.prepare('INSERT INTO files(id,owner,subject,payload) VALUES(?,?,?,?)');
    db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < files; i++) insert.run(name(i), 'owner', 'fixture', payload);
    db.exec('COMMIT');
    for (let i = 0; i < files; i += 64)
      await Promise.all(
        Array.from({ length: Math.min(64, files - i) }, (_, n) =>
          writeFile(path.join(dir, name(i + n)), ''),
        ),
      );
    const orphan = path.join(dir, name(files));
    const past = new Date(now - 120_000);
    await writeFile(orphan, 'old');
    await utimes(orphan, past, past);

    gc!();
    const baseline = process.memoryUsage().heapUsed;
    let firstLookupHeap: number | undefined;
    let catalogBatches = 0;
    let finalLookups = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const stmt = prepare(sql);
      if (sql.startsWith('SELECT entry.value AS name FROM json_each(?)')) {
        const all = stmt.all.bind(stmt);
        stmt.all = (...args: unknown[]) => {
          if (catalogBatches++ === 0) {
            gc!();
            firstLookupHeap = process.memoryUsage().heapUsed - baseline;
          }
          return Reflect.apply(all, stmt, args) as ReturnType<typeof all>;
        };
      } else if (sql.startsWith('SELECT 1 FROM (SELECT ? AS value) AS entry')) {
        const get = stmt.get.bind(stmt);
        stmt.get = (...args: unknown[]) => {
          finalLookups++;
          return Reflect.apply(get, stmt, args) as ReturnType<typeof get>;
        };
      }
      return stmt;
    };
    pruneChannel.subscribe(profile);
    assert.equal((await prune(store, { olderThanMs: 60_000, now })).files, 0);
    assert.equal(catalogBatches, Math.ceil((files + 1) / 128));
    assert.equal(finalLookups, 1);
    await assert.rejects(stat(orphan), { code: 'ENOENT' });
    assert.equal(db.prepare('SELECT count(*) AS n FROM files').get()!.n, files);
    assert.notEqual(firstLookupHeap, undefined);
    return {
      post_gc_heap_delta_at_first_lookup: firstLookupHeap,
      sweep_ms: sweepMs,
      catalog_batches: catalogBatches,
      final_lookups: finalLookups,
    };
  } finally {
    pruneChannel.unsubscribe(profile);
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
}

const samples = [];
for (let i = 0; i < trials; i++) samples.push(await trial());
console.log(JSON.stringify({ files, samples }));
