import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { terminal } from '../src/core/contracts.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup, waitFor } from '../test/helpers.js';

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '128' },
    concurrency: { type: 'string', default: '8' },
    trials: { type: 'string', default: '3' },
  },
});
const bounded = (value: string | undefined, max: number) => {
  const n = Number(value);
  assert.ok(Number.isSafeInteger(n) && n >= 1 && n <= max, `Expected an integer in [1, ${max}]`);
  return n;
};
const runs = bounded(values.runs, 1024);
const concurrency = bounded(values.concurrency, 16);
const trials = bounded(values.trials, 10);
const warmup = 16;
const summary = (items: number[]) => {
  const sorted = [...items].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(items.length * p) - 1];
  return {
    mean: items.reduce((sum, value) => sum + value, 0) / items.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
  };
};

async function trial() {
  const s = await setup(undefined, {
    platform: {
      owner: 'owner',
      registration: 'open',
      keyQuota: { rpm: 2000, maxConcurrentRuns: concurrency },
    },
  });
  const db = s.store.db;
  const exec = db.exec.bind(db);
  const prepare = s.store.prepare.bind(s.store);
  const finish = s.auth.accounting.finish.bind(s.auth.accounting);
  let active: { firstWrite?: number; released?: number; selects: number } | undefined;
  const samples: { settlement: number; writePhase: number; selects: number }[] = [];
  try {
    const model = 'agent/settlement-bench';
    s.store.publish('owner', makeBundle(agent({ id: model })));
    const platform = s.platform!;
    platform.putListing({ agentId: model, price: { perRun: 1, per1kTokens: 0.2 } });
    const account = await platform.createAccount({
      email: 'settlement-bench@example.test',
      password: 'fixture-password',
      credits: runs + warmup + 100,
    });
    const key = platform.createKey(account.id, 'settlement benchmark');
    const keyId = s.auth.authenticate('Bearer ' + key.token).keyId!;
    const runBatch = async (count: number) => {
      const request = async () => {
        const response = await s.request(
          'POST',
          '/v1/responses',
          { model, input: 'fixture' },
          key.token,
        );
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json().status, 'completed');
      };
      for (let i = 0; i < count; i += concurrency)
        await Promise.all(Array.from({ length: Math.min(count - i, concurrency) }, request));
    };
    await runBatch(warmup);
    await waitFor(() => s.auth.keyUsage(keyId).activeRuns === 0);

    // This clock starts after lock acquisition, at the first paid-row write, and ends at RELEASE.
    db.function('settlement_clock', () => {
      if (active) active.firstWrite ??= performance.now();
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER settlement_balance BEFORE UPDATE ON platform_accounts
      BEGIN SELECT settlement_clock(); END;
      CREATE TEMP TRIGGER settlement_ledger BEFORE UPDATE ON platform_ledger
      BEGIN SELECT settlement_clock(); END;`);
    db.exec = (sql) => {
      exec(sql);
      if (active && sql === 'RELEASE oaa_change' && !db.isTransaction)
        active.released = performance.now();
    };
    s.store.prepare = (sql) => {
      if (active && sql.trimStart().startsWith('SELECT')) active.selects++;
      return prepare(sql);
    };
    s.auth.accounting.finish = (...args) => {
      if (args[0] !== keyId || !args[4] || !terminal(args[4])) return finish(...args);
      assert.equal(db.isTransaction, false);
      const timing: NonNullable<typeof active> = { selects: 0 };
      active = timing;
      const start = performance.now();
      try {
        finish(...args);
        const end = performance.now();
        assert.ok(timing.firstWrite !== undefined && timing.released !== undefined);
        samples.push({
          settlement: (end - start) * 1000,
          writePhase: (timing.released - timing.firstWrite) * 1000,
          selects: timing.selects,
        });
      } finally {
        active = undefined;
      }
    };
    const start = performance.now();
    await runBatch(runs);
    await waitFor(() => samples.length === runs);
    const elapsed = performance.now() - start;
    const all = runs + warmup;
    assert.deepEqual(s.auth.keyUsage(keyId), {
      usedRuns: all,
      usedTokens: all * 15,
      activeRuns: 0,
    });
    assert.equal(s.driver.calls, all);
    const balance = platform.account(account.id).balance;
    assert.equal(balance, platform.ledgerSum(account.id));
    assert.equal(Math.round(balance * 1e6), (all + 100) * 1e6 - all * 1_003_000);
    return {
      fixture_ms: elapsed,
      settlement_us: summary(samples.map((x) => x.settlement)),
      first_write_through_release_us: summary(samples.map((x) => x.writePhase)),
      explicit_store_selects: summary(samples.map((x) => x.selects)),
    };
  } finally {
    s.auth.accounting.finish = finish;
    s.store.prepare = prepare;
    db.exec = exec;
    await s.cleanup();
  }
}

const samples = [];
for (let i = 0; i < trials; i++) samples.push(await trial());
console.log(JSON.stringify({ runs, concurrency, warmup, samples }));
