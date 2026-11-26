import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KeyUsage } from '../src/gateway/key-usage.js';
import { withSavepoint } from '../src/store/savepoint.js';
import { Store } from '../src/store/store.js';

async function fixture(check: (store: Store, usage: KeyUsage) => void) {
  const dir = await mkdtemp(path.join(tmpdir(), 'oaa-active-keys-'));
  let store: Store | undefined;
  try {
    store = new Store(dir);
    check(store, new KeyUsage(store));
  } finally {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const activeGroups = (usage: KeyUsage) =>
  (usage as unknown as { activeByKey: Map<string, { runs: Set<string> }> }).activeByKey;
const idleTotals = (usage: KeyUsage) =>
  (usage as unknown as { idle: ReadonlyMap<string, unknown> }).idle;

function churn(usage: KeyUsage) {
  for (let i = 0; i < 1100; i++) usage.keyUsage('cold:' + i);
}

test('historical key quotas are read on demand through a bounded LRU', async (t) => {
  await fixture((store) => {
    store.db.exec(`WITH RECURSIVE n(i) AS (VALUES (0) UNION ALL SELECT i+1 FROM n WHERE i<2047)
      INSERT INTO api_key_usage SELECT 'cold:'||i,'owner',5+i,2+i,0 FROM n`);
    const reads: string[] = [];
    const prepare = store.prepare.bind(store);
    let unavailable = false;
    t.mock.method(store, 'prepare', (sql: string) => {
      if (sql.includes(' FROM api_key_usage')) {
        assert.match(sql, /WHERE key_id=\?$/);
        if (unavailable) throw new Error('fixture usage read failed');
        reads.push(sql);
      }
      return prepare(sql);
    });
    const usage = new KeyUsage(store);
    assert.equal(reads.length, 0);
    assert.equal(idleTotals(usage).size, 0);
    assert.deepEqual(usage.listedUsage('cold:0', { used_tokens: 5, used_runs: 2 }), {
      usedTokens: 5,
      usedRuns: 2,
      activeRuns: 0,
    });
    assert.equal(idleTotals(usage).size, 0);
    assert.throws(
      () =>
        usage.checkQuota({
          name: 'fixture',
          owner: 'owner',
          keyId: 'cold:0',
          agents: ['*'],
          scopes: [],
          quota: { maxRuns: 2 },
        }),
      { code: 'run_quota_exceeded' },
    );
    assert.deepEqual(usage.keyUsage('cold:0'), { usedTokens: 5, usedRuns: 2, activeRuns: 0 });
    assert.equal(reads.length, 1);
    for (let i = 1; i <= 1024; i++) {
      usage.keyUsage('cold:' + i);
      usage.keyUsage('cold:0');
    }
    assert.equal(idleTotals(usage).size, 1024);
    assert.equal(idleTotals(usage).has('cold:0'), true);
    assert.equal(idleTotals(usage).has('cold:1'), false);
    assert.deepEqual(usage.keyUsage('cold:1'), { usedTokens: 6, usedRuns: 3, activeRuns: 0 });
    unavailable = true;
    assert.throws(() => usage.keyUsage('cold:2047'), /fixture usage read failed/);
    unavailable = false;
    assert.deepEqual(usage.keyUsage('cold:2047'), {
      usedTokens: 2052,
      usedRuns: 2049,
      activeRuns: 0,
    });
    assert.deepEqual(usage.keyUsage('missing'), { usedTokens: 0, usedRuns: 0, activeRuns: 0 });
  });
});

test('an evicted cold key cannot expose a staged admission, and rollback frees its pin', async () => {
  await fixture((store, usage) => {
    store.db.exec("INSERT INTO api_key_usage VALUES ('key','owner',12,3,0)");
    const prior = { usedTokens: 12, usedRuns: 3, activeRuns: 0 };
    let discard: (() => void) | undefined;
    assert.throws(
      () =>
        withSavepoint(store.db, () => {
          const publish = usage.stageBegin('key', 'owner', 'first')!;
          discard = publish.discard;
          churn(usage);
          assert.equal(idleTotals(usage).has('key'), false);
          assert.deepEqual(usage.keyUsage('key'), prior);
          assert.deepEqual(usage.listedUsage('key', { used_tokens: 12, used_runs: 4 }), prior);
          throw new Error('fixture rollback');
        }),
      /fixture rollback/,
    );
    discard!();
    assert.deepEqual(usage.keyUsage('key'), prior);
    withSavepoint(store.db, () => usage.stageBegin('key', 'owner', 'retry')!)();
    assert.deepEqual(usage.keyUsage('key'), { usedTokens: 12, usedRuns: 4, activeRuns: 1 });
    assert.equal(idleTotals(usage).has('key'), false);
  });
});

test('only confirmed releases drop an empty key group, without losing sibling reservations', async () => {
  await fixture((store, usage) => {
    const keyId = 'key';
    const principal = {
      name: 'fixture',
      owner: 'owner',
      keyId,
      agents: ['*'],
      scopes: [],
      quota: { maxConcurrentRuns: 2 },
    };
    usage.rejoin(keyId, 'first');
    usage.rejoin(keyId, 'second');
    usage.rejoin('other-key', 'another');
    const publish = withSavepoint(store.db, () => usage.stageFinish(keyId, 'owner', 'first', 4));
    assert.equal(usage.keyUsage(keyId).activeRuns, 2);
    assert.throws(() => usage.checkQuota(principal), { code: 'key_concurrency_limit' });
    publish();
    assert.equal(usage.keyUsage(keyId).activeRuns, 1);
    assert.deepEqual([...activeGroups(usage).get(keyId)!.runs], ['second']);
    usage.checkQuota(principal);

    // Commit without applying the callback, as on a lost settlement acknowledgement.
    withSavepoint(store.db, () => usage.stageFinish(keyId, 'owner', 'second', 7));
    churn(usage);
    assert.deepEqual(usage.keyUsage(keyId), { usedTokens: 4, usedRuns: 0, activeRuns: 1 });
    const totals = store
      .prepare('SELECT used_runs,used_tokens FROM api_key_usage WHERE key_id=?')
      .get(keyId)!;
    assert.equal(totals.used_tokens, 11);
    usage.confirmSettlement(keyId, 'second', Number(totals.used_runs), Number(totals.used_tokens));
    assert.equal(usage.keyUsage(keyId).usedTokens, 11);
    assert.equal(usage.keyUsage(keyId).activeRuns, 0);
    assert.equal(activeGroups(usage).has(keyId), false);
    assert.equal(usage.keyUsage('other-key').activeRuns, 1);

    usage.rejoin(keyId, 'resumed');
    const release = withSavepoint(store.db, () => usage.stageFinish(keyId, 'owner', 'resumed', 0));
    assert.equal(usage.keyUsage(keyId).activeRuns, 1);
    release();
    assert.equal(activeGroups(usage).has(keyId), false);
    assert.equal(usage.keyUsage(keyId).usedTokens, 11);
  });
});

test('completed zero-usage keys do not accumulate empty active groups', async () => {
  await fixture((store, usage) => {
    for (let i = 0; i < 512; i++) {
      const key = 'fixture-key-' + i;
      const run = 'fixture-run-' + i;
      usage.rejoin(key, run);
      withSavepoint(store.db, () => usage.stageFinish(key, 'owner', run, 0))();
      assert.equal(usage.keyUsage(key).activeRuns, 0);
    }
    assert.equal(activeGroups(usage).size, 0);
  });
});
