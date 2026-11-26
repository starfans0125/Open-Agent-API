import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { sha } from '../src/core/util.js';
import { Auth } from '../src/gateway/auth.js';
import { ADMIN, call, newKey, signup, withPlatform, type Setup } from './platform-http.js';

function loseIssuance(
  t: TestContext,
  s: Setup,
  outcome: 'commit' | 'rollback',
  immediatelyReadable = false,
) {
  const prepare = s.store.prepare.bind(s.store);
  const statement = prepare('INSERT INTO api_keys VALUES(?,?,?)');
  const run = statement.run.bind(statement);
  let issuedId: string | undefined;
  let writes = 0;
  let readable = immediatelyReadable;
  const io = () =>
    Object.assign(new Error('fixture key storage unavailable'), {
      code: 'ERR_SQLITE_ERROR',
      errcode: 10,
    });
  t.mock.method(statement, 'run', (...args: [string, string, string]) => {
    writes++;
    if (issuedId) return run(...args);
    if (outcome === 'rollback') s.store.db.exec('BEGIN IMMEDIATE');
    run(...args);
    if (outcome === 'rollback') s.store.db.exec('ROLLBACK');
    issuedId = args[0];
    throw io();
  });
  t.mock.method(s.store, 'prepare', (sql: string) => {
    if (
      issuedId &&
      !readable &&
      sql.startsWith('SELECT owner,payload,CAST(rowid AS TEXT) AS key_order')
    )
      throw io();
    return prepare(sql);
  });
  return {
    get id() {
      return issuedId;
    },
    get writes() {
      return writes;
    },
    restoreReadback() {
      readable = true;
    },
  };
}

test('a witnessed insert returns the one issued token, even with a lost acknowledgement and unavailable usage', async (t) => {
  await withPlatform({ maxKeysPerAccount: 1 }, async (s) => {
    const dev = await signup(s);
    const lost = loseIssuance(t, s, 'commit', true);
    const prepare = s.store.prepare.bind(s.store);
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (sql === 'SELECT used_tokens,used_runs FROM api_key_usage WHERE key_id=?')
        throw new Error('fixture usage is temporarily unavailable');
      return prepare(sql);
    });
    const key = await newKey(s, dev.session);
    assert.equal(key.id, lost.id);
    assert.equal(lost.writes, 1);
    assert.deepEqual(key.usage, { used_tokens: 0, used_runs: 0, active_runs: 0 });
    assert.equal(s.auth.revalidate('Bearer ' + key.token).keyId, key.id);
    const stored = String(
      s.store.db.prepare('SELECT payload FROM api_keys WHERE id=?').get(key.id)?.payload,
    );
    assert.equal(JSON.parse(stored).hash, sha(key.token));
    assert.equal(stored.includes(key.token), false);
    const over = await call(s, 'POST', '/v1/portal/keys', { name: 'extra' }, dev.session);
    assert.equal(over.json().error.code, 'key_limit_reached');
    assert.equal(lost.writes, 1);
  });
});

for (const outcome of ['commit', 'rollback'] as const) {
  test(`unreadable issuance holds only its account's slot until readback proves ${outcome}`, async (t) => {
    await withPlatform({ maxKeysPerAccount: 1 }, async (s) => {
      const dev = await signup(s);
      const other = await signup(s, 'independent@x.io');
      const lost = loseIssuance(t, s, outcome);
      const issue = () => call(s, 'POST', '/v1/portal/keys', { name: 'original' }, dev.session);
      const list = () => call(s, 'GET', '/v1/portal/keys', undefined, dev.session);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const unknown = await issue();
        assert.equal(unknown.statusCode, 409, unknown.body);
        assert.equal(unknown.json().error.code, 'effect_outcome_unknown');
        assert.equal(unknown.json().token, undefined);
        assert.deepEqual((await list()).json().data, []);
        assert.equal((await issue()).json().error.code, 'key_limit_reached');
        assert.equal(lost.writes, 1);
        await newKey(s, other.session, 'unrelated');
        assert.equal(lost.writes, 2, 'another account can still issue its own key');
        if (outcome === 'commit') {
          const earlyRevoke = await call(
            s,
            'DELETE',
            `/v1/portal/keys/${lost.id}`,
            undefined,
            dev.session,
          );
          assert.equal(earlyRevoke.json().error.code, 'effect_outcome_unknown');
        }
        t.mock.timers.tick(100);
        assert.equal((await issue()).json().error.code, 'key_limit_reached');
        lost.restoreReadback();
        t.mock.timers.tick(200);
        const visible = (await list()).json().data;
        if (outcome === 'commit') {
          assert.deepEqual(
            visible.map((row: { id: string }) => row.id),
            [lost.id],
          );
          assert.ok(visible.every((row: object) => !('token' in row) && !('hash' in row)));
          assert.equal((await issue()).json().error.code, 'key_limit_reached');
          assert.equal(
            (await call(s, 'DELETE', `/v1/portal/keys/${lost.id}`, undefined, dev.session))
              .statusCode,
            204,
          );
        } else assert.deepEqual(visible, []);
        assert.equal(lost.writes, 2, 'readback never retries issuance');
        const replacement = await newKey(s, dev.session, 'replacement');
        const reconstructed = new Auth(s.store);
        try {
          assert.deepEqual(
            reconstructed.accountKeys('owner', dev.account.id).map((row) => row.id),
            [replacement.id],
          );
        } finally {
          reconstructed.close();
        }
      } finally {
        t.mock.timers.reset();
      }
    });
  });
}

test('a late receipt preserves issuance order when another slot was available', async (t) => {
  await withPlatform({ maxKeysPerAccount: 2 }, async (s) => {
    const dev = await signup(s);
    const lost = loseIssuance(t, s, 'commit');
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const earlier = await call(s, 'POST', '/v1/portal/keys', { name: 'first' }, dev.session);
      assert.equal(earlier.json().error.code, 'effect_outcome_unknown');
      const later = await newKey(s, dev.session, 'second');
      const third = await call(s, 'POST', '/v1/portal/keys', { name: 'third' }, dev.session);
      assert.equal(third.json().error.code, 'key_limit_reached');
      lost.restoreReadback();
      t.mock.timers.tick(100);
      assert.deepEqual(
        s.platform!.keys(dev.account.id).map((row) => row.id),
        [later.id, lost.id],
      );
      assert.equal(lost.writes, 2);
    } finally {
      t.mock.timers.reset();
    }
  });
});

test('console-managed keys are not listed until issuance is witnessed', async (t) => {
  await withPlatform({}, async (s) => {
    const lost = loseIssuance(t, s, 'commit');
    const list = async () => (await call(s, 'GET', '/v1/keys', undefined, ADMIN)).json().data;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const result = await call(
        s,
        'POST',
        '/v1/keys',
        { name: 'fixture', agents: ['*'], scopes: ['read'] },
        ADMIN,
      );
      assert.equal(result.json().error.code, 'effect_outcome_unknown');
      assert.ok(!(await list()).some((row: { id: string }) => row.id === lost.id));
      lost.restoreReadback();
      t.mock.timers.tick(100);
      const item = (await list()).find((row: { id: string }) => row.id === lost.id);
      assert.ok(item);
      assert.equal(item.token, undefined);
      assert.equal(item.hash, undefined);
      assert.equal(lost.writes, 1);
    } finally {
      t.mock.timers.reset();
    }
  });
});
