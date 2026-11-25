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
  (usage as unknown as { activeByKey: Map<string, Set<string>> }).activeByKey;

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
    assert.deepEqual([...activeGroups(usage).get(keyId)!], ['second']);
    usage.checkQuota(principal);

    // Commit without applying the callback, as on a lost settlement acknowledgement.
    withSavepoint(store.db, () => usage.stageFinish(keyId, 'owner', 'second', 7));
    assert.equal(usage.keyUsage(keyId).activeRuns, 1);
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
