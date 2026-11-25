import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { sha } from '../src/core/util.js';
import { makeBundle } from '../src/lang/bundle.js';
import { REPLAY_PAGE_BYTES } from '../src/store/event-replay-size.js';
import { agent, FixtureModel, setup } from '../test/helpers.js';

const { values } = parseArgs({ options: { runs: { type: 'string', default: '32' } } });
const runs = Number(values.runs);
assert.ok(Number.isSafeInteger(runs) && runs >= 1 && runs <= 64);
const gc = global.gc;
assert.ok(gc, 'Run the benchmark with node --expose-gc');
const snapshot = async () => {
  await nextTurn();
  gc();
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers };
};
const text = (n: number) => n + 'x\u4e2d\u6587\u{1f600}\n"\\\u0001'.repeat(109_999);
const driver = new FixtureModel();
driver.call = async (_agent, _messages, _signal, emit) => {
  const answer = text(++driver.calls);
  emit(answer);
  return {
    text: answer,
    calls: [],
    finish: 'stop',
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  };
};

const s = await setup(driver);
try {
  s.store.publish('owner', makeBundle(agent()));
  const submit = async () => {
    const reply = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'fixture',
      background: true,
    });
    assert.equal(reply.statusCode, 200);
    const id = String(reply.json().id);
    assert.equal((await s.kernel.wait(id)).status, 'completed');
    return id;
  };
  await submit();
  const startHeap = await snapshot();
  const start = performance.now();
  const ids: string[] = [];
  for (let i = 0; i < runs; i++) ids.push(await submit());
  const generationMs = performance.now() - start;
  const retained = await snapshot();
  assert.equal(driver.calls, runs + 1);
  const delta = Object.fromEntries(
    (Object.keys(startHeap) as (keyof typeof startHeap)[]).map((k) => [
      k,
      retained[k] - startHeap[k],
    ]),
  );

  const cursors = ids.map((id, i) => {
    const row = s.store
      .prepare("SELECT id FROM events WHERE run_id=? AND type='response.completed'")
      .get(id)!;
    const after = Number(row.id) - 1;
    const pages = s.store.replayHistory(id, after, 500, REPLAY_PAGE_BYTES, true);
    const final = pages.events[0];
    assert.equal(final?.id, after + 1);
    assert.equal(final?.type, 'response.completed');
    const data = final.data.response as { output: [{ content: [{ text: string }] }] };
    assert.equal(sha(data.output[0].content[0].text), sha(text(i + 2)));
    return after;
  });
  let planned = 0;
  const planStart = performance.now();
  const passes = 50;
  for (let pass = 0; pass < passes; pass++)
    for (const [i, id] of ids.entries()) {
      const page = s.store.planReplayHistory(id, cursors[i]!, 500, REPLAY_PAGE_BYTES);
      assert.equal(page.count, 1);
      assert.ok(page.bytes > REPLAY_PAGE_BYTES);
      planned += page.bytes;
    }
  const planMs = performance.now() - planStart;
  const read = (id: string, expected: string) => {
    const start = performance.now();
    const output = s.store.runOutput(id, 'owner').output;
    const ms = performance.now() - start;
    assert.equal(sha(output[0]!.text), expected);
    return ms;
  };
  const recent = sha(text(runs + 1));
  let recentMs = 0;
  for (let i = 0; i < 12; i++) recentMs += read(ids.at(-1)!, recent);
  const older = ids.slice(0, 12);
  const olderMs = older.reduce((ms, id, i) => ms + read(id, sha(text(i + 2))), 0);
  console.log(
    JSON.stringify({
      runs,
      chars: text(1).length,
      generation_ms: generationMs,
      gc_retained_delta_bytes: delta,
      replay_plan: {
        calls: passes * runs,
        observed_bytes: planned,
        total_ms: planMs,
      },
      projection_reads: {
        newest_12_reads_ms: recentMs,
        oldest_count: older.length,
        oldest_total_ms: olderMs,
      },
    }),
  );
} finally {
  await s.cleanup();
}
