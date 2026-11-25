import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import type { RunEvent } from '../src/core/contracts.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup, token, waitFor } from '../test/helpers.js';

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '128' },
    trials: { type: 'string', default: '3' },
  },
});
function limit(raw: string | undefined, max: number) {
  const n = Number(raw);
  assert.ok(Number.isSafeInteger(n) && n > 0 && n <= max, `Expected an integer in [1, ${max}]`);
  return n;
}
const runs = limit(values.runs, 512);
const trials = limit(values.trials, 10);
const concurrency = 8;
const warmup = 16;
const answer = 'Fixture response.';
const distribution = (values: number[]) => {
  const ordered = [...values].sort((a, b) => a - b);
  return {
    count: values.length,
    p50_us: ordered[Math.ceil(values.length * 0.5) - 1] ?? null,
    p95_us: ordered[Math.ceil(values.length * 0.95) - 1] ?? null,
    total_us: values.reduce((a, b) => a + b, 0),
  };
};

async function trial() {
  const s = await setup();
  const db = s.store.db;
  const exec = db.exec.bind(db);
  const output = s.store.recordOutput.bind(s.store);
  const checkpointTimes: Record<string, number[]> = {};
  const firstText: number[] = [];
  const events = new Set<string>();
  let began: number | undefined;
  const observers = new Map<string, (event: RunEvent) => void>();
  try {
    const model = 'agent/output-bench';
    s.store.publish('owner', makeBundle(agent({ id: model })));
    const key = s.auth.authenticate('Bearer ' + token).keyId!;
    const calls = async (count: number) => {
      const ids: string[] = [];
      for (let at = 0; at < count; at += concurrency) {
        ids.push(
          ...(await Promise.all(
            Array.from({ length: Math.min(concurrency, count - at) }, async () => {
              const response = await s.request('POST', '/v1/responses', {
                model,
                input: 'fixture',
              });
              assert.equal(response.statusCode, 200, response.body);
              const body = response.json();
              assert.equal(body.status, 'completed');
              assert.equal(body.output[0]?.content[0]?.text, answer);
              return String(body.id);
            }),
          )),
        );
      }
      return ids;
    };
    await calls(warmup);
    await waitFor(() => s.auth.keyUsage(key).activeRuns === 0);

    db.function('measure_output_phase', (type) => {
      if (began !== undefined) events.add(String(type));
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER measure_output_phase AFTER INSERT ON events
      WHEN NEW.type IN ('response.output_item.added','response.output_text.delta','response.output_item.done')
      BEGIN SELECT measure_output_phase(NEW.type); END`);
    db.exec = (sql) => {
      exec(sql);
      if (sql === 'BEGIN IMMEDIATE') {
        began = performance.now();
        events.clear();
      } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        const now = performance.now();
        if (sql === 'COMMIT' && began !== undefined && events.size) {
          const names = [
            ...(events.has('response.output_item.added') ? ['open'] : []),
            ...(events.has('response.output_text.delta') ? ['text'] : []),
            ...(events.has('response.output_item.done') ? ['seal'] : []),
          ];
          (checkpointTimes[names.join('+')] ??= []).push((now - began) * 1000);
        }
        began = undefined;
        events.clear();
      }
    };
    s.store.recordOutput = (run, specs) => {
      if (specs.some((e) => e.type === 'response.output_item.added')) {
        const at = performance.now();
        const observe = (event: RunEvent) => {
          if (event.type !== 'response.output_text.delta') return;
          firstText.push((performance.now() - at) * 1000);
          s.store.events.off(run.id, observe);
          observers.delete(run.id);
        };
        observers.set(run.id, observe);
        s.store.events.on(run.id, observe);
      }
      return output(run, specs);
    };
    const at = performance.now();
    const ids = await calls(runs);
    await waitFor(() => s.auth.keyUsage(key).activeRuns === 0);
    const fixtureMs = performance.now() - at;
    assert.equal(firstText.length, runs);
    assert.equal(s.driver.calls, runs + warmup);
    for (const run of ids) {
      const history = s.store.history(run);
      const deltas = history.filter((e) => e.type === 'response.output_text.delta');
      assert.equal(deltas.map((e) => e.data.delta).join(''), answer);
      assert.equal(history.filter((e) => e.type === 'response.output_item.added').length, 1);
      assert.equal(history.filter((e) => e.type === 'response.output_item.done').length, 1);
    }
    return {
      fixture_ms: fixtureMs,
      write_phases: Object.fromEntries(
        Object.entries(checkpointTimes).map(([name, times]) => [name, distribution(times)]),
      ),
      first_text_after_attempt: distribution(firstText),
    };
  } finally {
    for (const [run, observe] of observers) s.store.events.off(run, observe);
    db.exec = exec;
    s.store.recordOutput = output;
    await s.cleanup();
  }
}

const samples = [];
for (let i = 0; i < trials; i++) samples.push(await trial());
console.log(JSON.stringify({ runs, concurrency, samples }));
