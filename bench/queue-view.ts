import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { queueViewFixture } from '../test/queue-view-fixture.js';

const { values } = parseArgs({
  options: {
    'per-owner': { type: 'string', default: '12' },
    chars: { type: 'string', default: '150000' },
    trials: { type: 'string', default: '3' },
  },
});
const integer = (text: string | undefined, min: number, max: number) => {
  const n = Number(text);
  assert.ok(Number.isInteger(n) && n >= min && n <= max);
  return n;
};
const perOwner = integer(values['per-owner'], 2, 30);
const chars = integer(values.chars, 1, 190_000);
const trials = integer(values.trials, 1, 10);
const median = (samples: number[]) => samples.sort((a, b) => a - b)[samples.length >> 1];

async function trial() {
  const s = await queueViewFixture(perOwner, chars);
  const run = s.store.run.bind(s.store);
  const prepare = s.store.prepare.bind(s.store);
  let fullReads = 0;
  let identityBatches = 0;
  try {
    s.store.run = (...args) => {
      fullReads++;
      return run(...args);
    };
    s.store.prepare = (sql) => {
      if (sql.startsWith('SELECT r.id,r.owner,r.agent_id FROM json_each(?) AS queued'))
        identityBatches++;
      return prepare(sql);
    };
    const measure = async (url: string) => {
      const reads = fullReads,
        batches = identityBatches;
      const start = performance.now();
      const response = await s.request('GET', url);
      const ms = performance.now() - start;
      assert.equal(response.statusCode, 200, response.body);
      const queue =
        url === '/v1/overview'
          ? response.json().runs.find((r: { id: string }) => r.id === s.target)?.queue
          : response.json().queue;
      assert.equal(queue?.ahead, perOwner);
      return { ms, full_reads: fullReads - reads, identity_batches: identityBatches - batches };
    };
    const state = '/v1/runs/' + s.target + '/state';
    const cold = await measure(state);
    const warm = [];
    const overview = [];
    for (let i = 0; i < 12; i++) {
      warm.push(await measure(state));
      overview.push(await measure('/v1/overview'));
    }
    assert.equal(s.driver.calls, 1);
    return {
      cold,
      warm_state_ms: median(warm.map((m) => m.ms)),
      overview_ms: median(overview.map((m) => m.ms)),
      overview_identity_batches: overview[0]!.identity_batches,
    };
  } finally {
    s.store.run = run;
    s.store.prepare = prepare;
    await s.cleanup();
  }
}

const samples = [];
for (let i = 0; i < trials; i++) samples.push(await trial());
console.log(JSON.stringify({ queued_ahead: 2 * perOwner, input_chars: chars, samples }));
