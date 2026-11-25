import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { pruneChannel } from '../src/store/prune-profile.js';
import { prune } from '../src/store/retention.js';
import { Store } from '../src/store/store.js';

const { values } = parseArgs({
  options: {
    kept: { type: 'string', default: '2500' },
    expired: { type: 'string', default: '1200' },
    trials: { type: 'string', default: '3' },
    foreign: { type: 'boolean' },
  },
});
const count = (value: string | undefined, min: number, max: number) => {
  const n = Number(value);
  assert.ok(Number.isInteger(n) && n >= min && n <= max);
  return n;
};
const kept = count(values.kept, 0, 10_000);
const expired = count(values.expired, 1, 10_000);
const trials = count(values.trials, 1, 10);

async function trial() {
  const dir = await mkdtemp(path.join(tmpdir(), 'oaa-prune-candidates-'));
  let store: Store | undefined;
  let profile: unknown;
  let yields = 0;
  const receive = (value: unknown) => {
    profile = value;
  };
  try {
    store = new Store(dir);
    const now = Date.now();
    const active = JSON.stringify({
      updatedAt: now,
      checkpoint: { messages: [{ content: 'x'.repeat(32 * 1024) }] },
    });
    const stale = JSON.stringify({ updatedAt: now - 120_000 });
    const insert = store.db.prepare(
      'INSERT INTO runs(id,owner,agent_id,session_id,status,payload) VALUES(?,?,?,?,?,?)',
    );
    store.db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < kept + expired; i++)
      insert.run(
        'run-' + i,
        i < kept && values.foreign ? 'foreign owner' : 'owner',
        'agent/fixture',
        'session-' + i,
        'completed',
        i < kept ? active : stale,
      );
    store.db.exec('COMMIT');
    pruneChannel.subscribe(receive);
    const report = await prune(store, {
      owner: 'owner',
      olderThanMs: 60_000,
      now,
      live: true,
      pause: async () => {
        yields++;
        await nextTurn();
      },
    });
    assert.equal(report.runs, expired);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM runs').get()!.n, kept);
    assert.ok(profile);
    return { yields, profile };
  } finally {
    pruneChannel.unsubscribe(receive);
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const samples = [];
for (let i = 0; i < trials; i++) samples.push(await trial());
console.log(JSON.stringify({ kept, expired, foreign: !!values.foreign, samples }));
