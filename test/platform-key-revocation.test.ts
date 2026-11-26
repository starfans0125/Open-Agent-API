import assert from 'node:assert/strict';
import test from 'node:test';
import { KeyRevocations } from '../src/gateway/key-revocation.js';
import { createGateway } from '../src/gateway/server.js';
import { principal, setup, waitFor } from './helpers.js';
import { ADMIN, call, newKey, signup, withPlatform } from './platform-http.js';

test('administrator revocation removes the portal key and immediately frees its slot', async () => {
  await withPlatform({ maxKeysPerAccount: 1 }, async (s) => {
    const dev = await signup(s);
    const other = await signup(s, 'other@x.io');
    const key = await newKey(s, dev.session, 'original');
    const url = `/v1/keys/${key.id}`;
    const scoped = s.auth.create(principal, 'restricted admin', ['agent/paid'], ['admin']);
    assert.equal((await call(s, 'DELETE', url, undefined, String(scoped.token))).statusCode, 403);
    assert.equal(
      (await call(s, 'DELETE', `/v1/portal/keys/${key.id}`, undefined, other.session)).statusCode,
      404,
    );
    assert.equal((await call(s, 'GET', '/v1/me', undefined, key.token)).statusCode, 200);
    const full = await call(s, 'POST', '/v1/portal/keys', { name: 'replacement' }, dev.session);
    assert.equal(full.statusCode, 409, full.body);
    assert.equal((await call(s, 'DELETE', url, undefined, ADMIN)).statusCode, 204);
    const list = await call(s, 'GET', '/v1/portal/keys', undefined, dev.session);
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(list.json().data, []);
    assert.equal((await call(s, 'GET', '/v1/me', undefined, key.token)).statusCode, 401);
    const replacement = await newKey(s, dev.session, 'replacement');
    assert.notEqual(replacement.id, key.id);
    assert.equal((await call(s, 'DELETE', url, undefined, ADMIN)).statusCode, 204);
    const replaced = await call(s, 'GET', '/v1/portal/keys', undefined, dev.session);
    assert.deepEqual(
      replaced.json().data.map((k: { id: string }) => k.id),
      [replacement.id],
    );
  });
});

test('revoking a paid run key does not lose its outstanding settlement across restart', async () => {
  await withPlatform({ maxKeysPerAccount: 1 }, async (s) => {
    await call(
      s,
      'PUT',
      '/v1/platform/listings',
      { agent_id: 'agent/paid', price: { per_run: 1, per_1k_tokens: 1 } },
      ADMIN,
    );
    const dev = await signup(s);
    await call(
      s,
      'POST',
      `/v1/platform/accounts/${dev.account.id}/credit`,
      { amount: 10, note: 'fixture' },
      ADMIN,
    );
    const key = await newKey(s, dev.session);
    const db = s.store.db;
    db.exec(`CREATE TEMP TRIGGER delay_revoked_key_accounting BEFORE DELETE ON api_key_pending_runs
      BEGIN SELECT RAISE(ABORT,'fixture settlement unavailable'); END`);
    const submitted = await s.request(
      'POST',
      '/v1/responses',
      { model: 'agent/paid', input: 'fixture' },
      key.token,
    );
    assert.equal(submitted.statusCode, 200, submitted.body);
    const runId = submitted.json().id as string;
    const pending = db.prepare('SELECT key_id FROM api_key_pending_runs WHERE run_id=?');
    assert.equal(pending.get(runId)?.key_id, key.id);
    const readLedger = 'SELECT status,tokens,amount FROM platform_ledger WHERE run_id=?';
    assert.deepEqual(
      { ...db.prepare(readLedger).get(runId) },
      { status: 'in_progress', tokens: 0, amount: -1_000_000 },
    );
    assert.equal((await call(s, 'DELETE', `/v1/keys/${key.id}`, undefined, ADMIN)).statusCode, 204);
    const replacement = await newKey(s, dev.session, 'replacement');
    assert.equal(pending.get(runId)?.key_id, key.id);
    await s.app.close();
    const next = await createGateway(s.config, s.runtime);
    try {
      await next.app.ready();
      const ledger = next.store.db.prepare(readLedger);
      await waitFor(() => ledger.get(runId)?.status === 'completed');
      assert.deepEqual(
        { ...ledger.get(runId) },
        { status: 'completed', tokens: 15, amount: -1_015_000 },
      );
      assert.equal(next.auth.keyUsage(key.id).usedTokens, 15);
      assert.equal(next.platform!.ledgerSum(dev.account.id), 8.985);
      assert.equal(
        next.store.db.prepare('SELECT 1 FROM api_key_pending_runs WHERE run_id=?').get(runId),
        undefined,
      );
      assert.deepEqual(
        next.platform!.keys(dev.account.id).map((k) => k.id),
        [replacement.id],
      );
      assert.throws(() => next.auth.authenticate('Bearer ' + key.token), { code: 'unauthorized' });
      assert.equal(s.driver.calls, 1, 'settlement did not rerun the agent');
    } finally {
      await next.app.close();
    }
  });
});

test('only a durably written revocation releases a quota slot, even after a lost acknowledgement', async (t) => {
  await withPlatform({ maxKeysPerAccount: 1 }, async (s) => {
    const dev = await signup(s);
    const key = await newKey(s, dev.session);
    const url = `/v1/keys/${key.id}`;
    const db = s.store.db;
    db.exec(
      `CREATE TEMP TRIGGER ignore_revocation BEFORE UPDATE ON api_keys BEGIN SELECT RAISE(IGNORE); END`,
    );
    const failed = await call(s, 'DELETE', url, undefined, ADMIN);
    assert.equal(failed.statusCode, 500, failed.body);
    assert.equal(failed.json().error.code, 'persistence_failed');
    assert.equal((await call(s, 'GET', '/v1/me', undefined, key.token)).statusCode, 200);
    const occupied = await call(s, 'POST', '/v1/portal/keys', { name: 'replacement' }, dev.session);
    assert.equal(occupied.json().error.code, 'key_limit_reached');
    db.exec('DROP TRIGGER ignore_revocation');
    const update = s.store.prepare(
      'UPDATE api_keys SET payload=? WHERE id=? AND owner=? AND payload=?',
    );
    const write = update.run.bind(update);
    let lost = false;
    t.mock.method(update, 'run', (...args: [string, string, string, string]) => {
      const result = write(...args);
      if (!lost) {
        lost = true;
        throw Object.assign(new Error('fixture lost revoke acknowledgement'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      }
      return result;
    });
    const confirmed = await call(s, 'DELETE', url, undefined, ADMIN);
    assert.ok(lost);
    assert.equal(confirmed.statusCode, 204, confirmed.body);
    assert.equal((await call(s, 'GET', '/v1/me', undefined, key.token)).statusCode, 401);
    assert.deepEqual(s.platform!.keys(dev.account.id), []);
    assert.notEqual((await newKey(s, dev.session, 'replacement')).id, key.id);
  });
});

for (const outcome of ['commit', 'rollback'] as const) {
  test(`an unreadable revocation fences the key until online readback proves ${outcome}`, async (t) => {
    await withPlatform({ maxKeysPerAccount: 1, keyQuota: { rpm: 1 } }, async (s) => {
      const dev = await signup(s);
      const other = await signup(s, 'independent@x.io');
      const key = await newKey(s, dev.session);
      const independent = await newKey(s, other.session);
      const header = 'Bearer ' + key.token;
      const saved = s.auth.revalidate(header);
      const changes: string[] = [];
      s.store.events.on('authorization', ({ owner }: { owner: string }) => {
        if (owner !== saved.owner) return;
        try {
          s.auth.revalidate(header);
        } catch (error) {
          changes.push((error as { code: string }).code);
        }
      });
      assert.equal((await call(s, 'GET', '/v1/me', undefined, key.token)).statusCode, 200);

      const db = s.store.db;
      const update = s.store.prepare(
        'UPDATE api_keys SET payload=? WHERE id=? AND owner=? AND payload=?',
      );
      const write = update.run.bind(update);
      const prepare = s.store.prepare.bind(s.store);
      const io = () =>
        Object.assign(new Error('fixture readback unavailable'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 10,
        });
      let writes = 0;
      let readable = false;
      t.mock.method(update, 'run', (...args: [string, string, string, string]) => {
        writes++;
        if (outcome === 'rollback') db.exec('BEGIN IMMEDIATE');
        write(...args);
        if (outcome === 'rollback') db.exec('ROLLBACK');
        throw io();
      });
      t.mock.method(s.store, 'prepare', (sql: string) => {
        if (writes && !readable && sql === 'SELECT payload FROM api_keys WHERE id=? AND owner=?')
          throw io();
        return prepare(sql);
      });
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const url = `/v1/keys/${key.id}`;
        const revoke = await call(s, 'DELETE', url, undefined, ADMIN);
        assert.equal(revoke.statusCode, 409, revoke.body);
        assert.equal(revoke.json().error.code, 'effect_outcome_unknown');
        assert.deepEqual(
          changes,
          ['effect_outcome_unknown'],
          'existing observers revalidate as soon as the key freezes',
        );
        const frozen = await call(s, 'GET', '/v1/me', undefined, key.token);
        assert.equal(frozen.statusCode, 409, frozen.body);
        assert.equal(frozen.json().error.code, 'effect_outcome_unknown');
        assert.throws(() => s.auth.checkQuotaForRun(saved), { code: 'effect_outcome_unknown' });
        assert.throws(() => s.auth.refreshPrincipal(saved), { code: 'effect_outcome_unknown' });
        assert.equal(
          (await call(s, 'GET', '/v1/me', undefined, independent.token)).statusCode,
          200,
        );
        const repeated = await call(
          s,
          'DELETE',
          `/v1/portal/keys/${key.id}`,
          undefined,
          dev.session,
        );
        assert.equal(repeated.statusCode, 409, repeated.body);
        assert.equal(writes, 1);
        const occupied = await call(
          s,
          'POST',
          '/v1/portal/keys',
          { name: 'replacement' },
          dev.session,
        );
        assert.equal(occupied.json().error.code, 'key_limit_reached');

        t.mock.timers.tick(100);
        assert.throws(() => s.auth.revalidate(header), { code: 'effect_outcome_unknown' });
        readable = true;
        const quota = await call(s, 'POST', `${url}/quota`, { quota: { rpm: 2 } }, ADMIN);
        assert.equal(quota.statusCode, 409, quota.body);
        assert.equal(quota.json().error.code, 'effect_outcome_unknown');
        t.mock.timers.tick(200);
        if (outcome === 'commit') {
          assert.throws(() => s.auth.revalidate(header), { code: 'unauthorized' });
          assert.deepEqual(s.platform!.keys(dev.account.id), []);
          assert.notEqual((await newKey(s, dev.session, 'replacement')).id, key.id);
        } else {
          assert.equal(s.auth.revalidate(header).keyId, key.id);
          assert.throws(() => s.auth.authenticate(header), { code: 'rate_limited' });
          assert.deepEqual(
            s.platform!.keys(dev.account.id).map((row) => row.id),
            [key.id],
          );
        }
        assert.equal(writes, 1, 'readback never wrote another revocation');
      } finally {
        t.mock.timers.reset();
      }
    });
  });
}

test('revocation readback yields between bounded pages and reaches every queued key', async (t) => {
  const s = await setup();
  const recovery = new KeyRevocations(s.store, () =>
    assert.fail('every fixture write rolled back'),
  );
  try {
    const records = Array.from({ length: 34 }, () => {
      const made = s.auth.create(principal, 'fixture', ['*'], ['read']);
      return recovery.readKey(principal.owner, String(made.id))!;
    });
    const prepare = s.store.prepare.bind(s.store);
    const unavailable = () =>
      Object.assign(new Error('fixture cannot read back'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 10,
      });
    let writes = 0,
      reads = 0,
      readable = false;
    t.mock.method(
      prepare('UPDATE api_keys SET payload=? WHERE id=? AND owner=? AND payload=?'),
      'run',
      () => {
        writes++;
        throw unavailable();
      },
    );
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (sql === 'SELECT payload FROM api_keys WHERE id=? AND owner=?') {
        if (!readable) throw unavailable();
        reads++;
      }
      return prepare(sql);
    });
    t.mock.method(performance, 'now', () => 0);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const record of records)
      assert.throws(() => recovery.revoke(record), { code: 'effect_outcome_unknown' });
    readable = true;
    t.mock.timers.tick(100);
    assert.equal(reads, 16);
    assert.throws(() => recovery.requireConfirmed(records[16]!.key.id), {
      code: 'effect_outcome_unknown',
    });
    t.mock.timers.tick(1);
    assert.equal(reads, 32);
    t.mock.timers.tick(1);
    assert.equal(reads, records.length);
    assert.equal(writes, records.length);
    for (const { key } of records) assert.doesNotThrow(() => recovery.requireConfirmed(key.id));
  } finally {
    recovery.close();
    t.mock.timers.reset();
    await s.cleanup();
  }
});
