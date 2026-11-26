import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { sha } from '../src/core/util.js';
import { Auth } from '../src/gateway/auth.js';
import { KeyRateLimits } from '../src/gateway/key-rate-limits.js';
import { setup, token } from './helpers.js';

const limiter = (auth: Auth) => (auth as unknown as { rates: KeyRateLimits }).rates;
const state = (limits: KeyRateLimits) =>
  limits as unknown as {
    windows: ReadonlyMap<string, unknown>;
    timer?: NodeJS.Timeout;
    sweep?: unknown;
  };

function clock(t: TestContext) {
  let wall = 1_800_000_000_000;
  let elapsed = 0;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return {
    advance(ms: number, wallDelta = ms) {
      wall += wallDelta;
      elapsed += ms;
      t.mock.timers.tick(ms);
    },
    moveWall(ms: number) {
      wall += ms;
    },
  };
}

test('idle sweeps expire old windows without resetting a younger limit', (t) => {
  const time = clock(t);
  const limits = new KeyRateLimits();
  t.after(() => limits.close());
  limits.consume('old', 1);
  time.advance(30_000);
  limits.consume('younger', 1);
  time.advance(30_000);
  assert.deepEqual([...state(limits).windows.keys()], ['younger']);
  assert.throws(() => limits.consume('younger', 1), {
    code: 'rate_limited',
    retryAfterSeconds: 30,
  });
  // Rejected calls still count, even if an administrator raises the cap in this window.
  limits.consume('younger', 3);
  assert.throws(() => limits.consume('younger', 3), { code: 'rate_limited' });
  time.advance(60_000);
  assert.equal(state(limits).windows.size, 0);
  assert.equal(state(limits).timer, undefined);
});

test('cleanup cannot mistake a temporary wall-clock jump for elapsed time', (t) => {
  const time = clock(t);
  const limits = new KeyRateLimits();
  t.after(() => limits.close());
  limits.consume('first', 1);
  time.advance(59_000);
  limits.consume('younger', 1);
  const jump = 3_600_000;
  time.advance(1000, 1000 + jump);
  assert.deepEqual([...state(limits).windows.keys()], ['younger']);
  time.moveWall(-jump);
  assert.throws(() => limits.consume('younger', 1), {
    code: 'rate_limited',
    retryAfterSeconds: 59,
  });
});

test('bulk expiry yields and preserves a window renewed between slices', (t) => {
  const time = clock(t);
  const limits = new KeyRateLimits();
  t.after(() => limits.close());
  for (let i = 0; i < 300; i++) limits.consume(`window-${i}`, 1);
  time.advance(60_000);
  assert.equal(state(limits).windows.size, 172);
  assert.ok(state(limits).sweep);
  limits.consume('window-299', 1);
  limits.consume('later', 1);
  time.advance(1);
  assert.equal(state(limits).windows.size, 45);
  time.advance(1);
  assert.deepEqual([...state(limits).windows.keys()], ['window-299', 'later']);
  assert.equal(state(limits).sweep, undefined);
  assert.throws(() => limits.consume('window-299', 1), { code: 'rate_limited' });
  limits.close();
  assert.equal(state(limits).timer, undefined);
  assert.equal(state(limits).windows.size, 0);
  assert.throws(() => limits.consume('later', 1), { code: 'shutting_down' });
});

test('revoked managed and developer keys do not retain rate counters', async () => {
  const s = await setup(undefined, { platform: { owner: 'owner', registration: 'open' } });
  try {
    const p = s.auth.revalidate('Bearer ' + token);
    const windows = state(limiter(s.auth));
    for (let i = 0; i < 1024; i++) {
      const made = s.auth.create(p, 'rotation-fixture', ['agent/test'], ['read']);
      const bearer = 'Bearer ' + String(made.token);
      s.auth.authenticate(bearer);
      assert.equal(windows.windows.size, 1);
      s.auth.revoke(p, String(made.id));
      assert.equal(windows.windows.size, 0);
      assert.throws(() => s.auth.authenticate(bearer), { code: 'unauthorized' });
    }
    const platform = s.platform!;
    const account = await platform.createAccount({
      email: 'rate-window@example.test',
      password: 'fixture-password',
    });
    const key = platform.createKey(account.id, 'fixture');
    s.auth.authenticate('Bearer ' + key.token);
    assert.equal(windows.windows.size, 1);
    platform.revokeKey(account.id, key.id);
    assert.equal(windows.windows.size, 0);
    assert.equal(windows.timer, undefined);
    assert.throws(() => s.auth.authenticate('Bearer ' + key.token), { code: 'unauthorized' });
  } finally {
    await s.cleanup();
  }
});

test('revoking a duplicate stored key cannot reset an active configured window', async () => {
  const s = await setup();
  let auth: Auth | undefined;
  try {
    const p = s.auth.revalidate('Bearer ' + token);
    const imported = s.auth.create(p, 'legacy-alias', ['*'], ['read']);
    s.store
      .prepare("UPDATE api_keys SET payload=json_set(payload,'$.hash',?) WHERE id=?")
      .run(sha(token), String(imported.id));
    auth = new Auth(s.store);
    await auth.load(s.config);
    auth.updateQuota(p, 'config:test', { rpm: 1 });
    auth.authenticate('Bearer ' + token);
    auth.revoke(p, String(imported.id));
    assert.throws(() => auth!.authenticate('Bearer ' + token), { code: 'rate_limited' });
  } finally {
    auth?.close();
    await s.cleanup();
  }
});
