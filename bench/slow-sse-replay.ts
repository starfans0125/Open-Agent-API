import assert from 'node:assert/strict';
import { get, type ClientRequest } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { AbortableWait } from '../src/core/abortable-wait.js';
import type { RunEvent } from '../src/core/contracts.js';
import { sha } from '../src/core/util.js';
import { createGateway } from '../src/gateway/server.js';
import { replayBudget } from '../src/gateway/replay-budget.js';
import { streamSlots } from '../src/gateway/stream-slots.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, setup, token, waitFor } from '../test/helpers.js';
import type { ReadProbeReport } from './caller-cancel-read-probe.js';
import { profileSseMemory } from './sse-memory-profile.js';

const { values } = parseArgs({
  options: {
    clients: { type: 'string', default: '8' },
    trials: { type: 'string', default: '3' },
    'profile-memory': { type: 'boolean' },
    'distinct-runs': { type: 'boolean' },
  },
});
const clients = Number(values.clients);
const trials = Number(values.trials);
assert.ok(Number.isInteger(clients) && clients >= 1 && clients <= 24);
assert.ok(Number.isInteger(trials) && trials >= 1 && trials <= 10);
const text = 'x\u4e2d\u6587\u{1f600}\n"\\\u0001'.repeat(110_000);
const chunk = 256;
const tail = 250;
const pauseMs = 650;
const runCount = values['distinct-runs'] ? clients : 1;
const fixtureText = (index: number) => String.fromCharCode(97 + index) + text.slice(1);

function healthSummary(report: ReadProbeReport, start: number, end: number) {
  const samples = report.samples.filter((x) => x.at >= start && x.at < end);
  const durations = samples
    .filter((x) => x.ok)
    .map((x) => x.ms)
    .sort((a, b) => a - b);
  return {
    count: samples.length,
    failures: samples.length - durations.length,
    missed_starts: report.missedStarts.filter((at) => at >= start && at < end).length,
    p95_ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
    max_ms: durations.at(-1) ?? null,
  };
}

async function trial() {
  const driver = new FixtureModel();
  driver.call = async (_agent, _messages, _signal, emit) => {
    const answer = fixtureText(driver.calls++);
    for (let i = 0; i < answer.length; i += chunk) emit(answer.slice(i, i + chunk));
    return {
      text: answer,
      calls: [],
      finish: 'stop',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    };
  };
  const s = await setup(driver);
  let next: Awaited<ReturnType<typeof createGateway>> | undefined;
  let worker: Worker | undefined;
  let profiling: ReturnType<typeof profileSseMemory> | undefined;
  const requests: ClientRequest[] = [];
  try {
    const model = 'agent/slow-replay-fixture';
    s.store.publish('owner', makeBundle(agent({ id: model })));
    const runs: { id: string; after: number; fullHash: string; tailHash: string }[] = [];
    const cursor = s.store.prepare(
      "SELECT id FROM events WHERE run_id=? AND type='response.output_text.delta' ORDER BY id DESC LIMIT 1 OFFSET ?",
    );
    for (let index = 0; index < runCount; index++) {
      const finished = await s.request('POST', '/v1/responses', { model, input: 'fixture' });
      assert.equal(finished.statusCode, 200);
      const body = finished.json();
      const id = String(body.id);
      const answer = fixtureText(index);
      const fullHash = sha(answer);
      assert.equal(sha(body.output[0].content[0].text), fullHash);
      runs.push({
        id,
        after: Number(cursor.get(id, tail)!.id),
        fullHash,
        tailHash: sha(answer.slice((Math.ceil(answer.length / chunk) - tail) * chunk)),
      });
    }
    assert.equal(new Set(runs.map((run) => run.fullHash)).size, runCount);
    await s.app.close();
    next = await createGateway(s.config, s.runtime);
    const gw = next;
    const base = await gw.listen();
    const principal = gw.auth.authenticate('Bearer ' + token);
    const url = (id: string) => `${base}/v1/runs/${id}/events`;
    assert.equal(new URL(base).hostname, '127.0.0.1');

    const queued = Array.from({ length: clients }, () => 0);
    gw.app.server.prependListener('request', (req, res) => {
      const raw = req.headers['x-fixture-client'];
      if (typeof raw !== 'string') return;
      const index = Number(raw);
      const write = res.write;
      res.write = function (this: typeof res, ...args: unknown[]) {
        const start = profiling ? performance.now() : 0;
        const result = Reflect.apply(write, this, args) as boolean;
        profiling?.observeWrite(performance.now() - start);
        queued[index] = Math.max(queued[index]!, this.writableLength);
        return result;
      };
    });
    const recent = gw.store.recentHistory.bind(gw.store);
    const replay = gw.store.replayHistory?.bind(gw.store);
    const ranges: [string, number, number][] = [];
    let historyMs = 0,
      snapshotReads = 0;
    gw.store.recentHistory = (...args) => {
      const start = performance.now();
      const result = recent(...args);
      historyMs += performance.now() - start;
      if (result.length) ranges.push([args[0], result[0]!.id, result.at(-1)!.id]);
      profiling?.observeHistory();
      return result;
    };
    if (replay)
      gw.store.replayHistory = (...args) => {
        const start = performance.now();
        const result = replay(...args);
        historyMs += performance.now() - start;
        const events = result.events;
        if (events.length) ranges.push([args[0], events[0]!.id, events.at(-1)!.id]);
        profiling?.observeHistory();
        return result;
      };
    const snapshot = gw.store.run.bind(gw.store);
    gw.store.run = (...args) => {
      snapshotReads++;
      return snapshot(...args);
    };
    worker = new Worker(new URL('./caller-cancel-read-probe.js', import.meta.url), {
      execArgv: [],
      workerData: { url: base + '/health', token },
    });
    const ready = Promise.withResolvers<void>();
    const report = Promise.withResolvers<ReadProbeReport>();
    worker.on('message', (message: 'ready' | ReadProbeReport) => {
      if (message === 'ready') ready.resolve();
      else report.resolve(message);
    });
    worker.once('error', (error) => {
      ready.reject(error);
      report.reject(error);
    });
    void report.promise.catch(() => {});
    await new AbortableWait(ready.promise).wait(AbortSignal.timeout(10_000));
    if (values['profile-memory']) profiling = profileSseMemory(new Set(runs.map((run) => run.id)));
    const launch = Date.now();
    await new AbortableWait(
      Promise.all(
        Array.from(
          { length: clients },
          (_, index) =>
            new Promise<void>((resolve, reject) => {
              const run = runs[index % runCount]!;
              const request = get(
                url(run.id),
                {
                  agent: false,
                  headers: {
                    authorization: 'Bearer ' + token,
                    'last-event-id': String(run.after),
                    'x-fixture-client': String(index),
                  },
                },
                (response) => {
                  try {
                    assert.equal(response.statusCode, 200);
                    response.pause();
                    response.socket.pause();
                    resolve();
                  } catch (error) {
                    reject(error);
                  }
                },
              );
              requests.push(request);
              request.on('error', reject);
            }),
        ),
      ),
    ).wait(AbortSignal.timeout(10_000));
    const connected = Date.now();
    await sleep(pauseMs);
    const stopped = Date.now();
    worker.postMessage('stop');
    const timings = await new AbortableWait(report.promise).wait(AbortSignal.timeout(10_000));
    const memory = profiling?.finish();
    profiling = undefined;
    const budget = replayBudget(gw.store);
    const pausedBudget = budget.usage();
    requests.forEach((request) => request.destroy());
    await waitFor(() => streamSlots(gw.store).count(principal).subject === 0);
    assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
    gw.store.recentHistory = recent;
    if (replay) gw.store.replayHistory = replay;
    gw.store.run = snapshot;
    const bytes = gw.store.prepare(
      'SELECT sum(length(CAST(payload AS BLOB))) AS bytes FROM events WHERE run_id=? AND id BETWEEN ? AND ?',
    );
    const maxPage = ranges.reduce(
      (largest, [run, first, last]) =>
        Math.max(largest, Number(bytes.get(run, first, last)?.bytes ?? 0)),
      0,
    );

    for (const run of runs) {
      const resumed = await fetch(url(run.id), {
        headers: { authorization: 'Bearer ' + token, 'last-event-id': String(run.after) },
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(resumed.status, 200);
      const suffix: string[] = [];
      let last = run.after;
      let terminal: RunEvent | undefined;
      for (const line of (await resumed.text()).split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const event = JSON.parse(line.slice(6)) as RunEvent;
        assert.equal(event.runId, run.id);
        assert.ok(event.id > last);
        last = event.id;
        if (event.type === 'response.output_text.delta') suffix.push(String(event.data.delta));
        if (event.type === 'response.completed') terminal = event;
      }
      assert.ok(terminal);
      assert.equal(last, terminal.id);
      const result = terminal.data.response as { output: { content: { text: string }[] }[] };
      assert.equal(sha(result.output[0]!.content[0]!.text), run.fullHash);
      assert.equal(suffix.length, tail);
      assert.equal(sha(suffix.join('')), run.tailHash);
    }
    assert.equal(driver.calls, runCount);
    return {
      connect_ms: connected - launch,
      largest_history_page_payload_bytes: maxPage,
      history_ms: historyMs,
      full_run_reads: snapshotReads,
      max_response_queue_bytes: Math.max(...queued),
      per_connection_queue_bytes: queued,
      paused_replay_budget: pausedBudget,
      health_under_load: healthSummary(timings, launch, stopped),
      health_first_400ms: healthSummary(timings, launch, launch + 400),
      ...(memory ? { memory } : {}),
    };
  } finally {
    profiling?.dispose();
    requests.forEach((request) => request.destroy());
    await worker?.terminate();
    await next?.app.close();
    await s.cleanup();
  }
}

const samples = [];
for (let i = 0; i < trials; i++) samples.push(await trial());
console.log(
  JSON.stringify({ clients, runs: runCount, chars: text.length, pause_ms: pauseMs, samples }),
);
