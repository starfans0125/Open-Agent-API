import assert from 'node:assert/strict';
import { get, type ClientRequest } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { AbortableWait } from '../src/core/abortable-wait.js';
import type { RunEvent } from '../src/core/contracts.js';
import { sha } from '../src/core/util.js';
import { replayBudget } from '../src/gateway/replay-budget.js';
import { streamSlots } from '../src/gateway/stream-slots.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, setup, token, waitFor } from '../test/helpers.js';
import { profileSseMemory } from './sse-memory-profile.js';

const { values } = parseArgs({
  options: {
    clients: { type: 'string', default: '24' },
    trials: { type: 'string', default: '3' },
    'profile-memory': { type: 'boolean' },
  },
});
const clients = Number(values.clients);
const trials = Number(values.trials);
assert.ok(Number.isInteger(clients) && clients >= 1 && clients <= 24);
assert.ok(Number.isInteger(trials) && trials >= 1 && trials <= 10);
const text = 'x\u4e2d\u6587\u{1f600}\n"\\\u0001'.repeat(110_000);
const wait = <T>(promise: Promise<T>) =>
  new AbortableWait(promise).wait(AbortSignal.timeout(10_000));

async function trial() {
  const produce = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const model = new FixtureModel();
  model.call = async (_agent, _messages, _signal, emit) => {
    model.calls++;
    entered.resolve();
    await produce.promise;
    emit(text);
    return {
      text,
      calls: [],
      finish: 'stop',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    };
  };
  const s = await setup(model);
  const requests: ClientRequest[] = [];
  let profile: ReturnType<typeof profileSseMemory> | undefined;
  let queuePeak = 0;
  try {
    s.store.publish('owner', makeBundle(agent()));
    s.app.server.prependListener('request', (req, res) => {
      if (!req.headers['x-fixture-live']) return;
      const write = res.write;
      res.write = function (this: typeof res, ...args: unknown[]) {
        const start = profile ? performance.now() : 0;
        const result = Reflect.apply(write, this, args) as boolean;
        profile?.observeWrite(performance.now() - start);
        queuePeak = Math.max(queuePeak, this.writableLength);
        return result;
      };
    });
    const base = await s.listen();
    assert.equal(new URL(base).hostname, '127.0.0.1');
    const submitted = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'fixture',
      background: true,
    });
    assert.equal(submitted.statusCode, 200);
    const run = String(submitted.json().id);
    await wait(entered.promise);
    const url = base + '/v1/runs/' + run + '/events';
    const p = s.auth.authenticate('Bearer ' + token);
    await wait(
      Promise.all(
        Array.from(
          { length: clients },
          () =>
            new Promise<void>((resolve, reject) => {
              const request = get(
                url,
                {
                  agent: false,
                  headers: { authorization: 'Bearer ' + token, 'x-fixture-live': '1' },
                },
                (res) => {
                  res.on('error', reject);
                  if (res.statusCode !== 200) return reject(Error('Fixture stream could not open'));
                  res.pause();
                  res.socket.pause();
                  resolve();
                },
              );
              request.on('error', reject);
              requests.push(request);
            }),
        ),
      ),
    );
    assert.equal(streamSlots(s.store).count(p).subject, clients);
    if (values['profile-memory']) {
      profile = profileSseMemory(new Set([run]));
      const plan = s.store.planReplayHistory.bind(s.store);
      const read = s.store.replayHistory.bind(s.store);
      s.store.planReplayHistory = (...args) => {
        const result = plan(...args);
        profile?.observeReplayPlan();
        return result;
      };
      s.store.replayHistory = (...args) => {
        const result = read(...args);
        profile?.observeHistory();
        return result;
      };
    }
    const start = performance.now();
    produce.resolve();
    const finished = await s.kernel.wait(run);
    const completionMs = performance.now() - start;
    assert.equal(finished.status, 'completed');
    await delay(650);
    const memory = profile?.finish();
    profile = undefined;
    const budget = replayBudget(s.store);
    const pausedBudget = budget.usage();
    requests.forEach((request) => request.destroy());
    await waitFor(() => streamSlots(s.store).count(p).subject === 0);
    assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
    const after =
      Number(
        s.store
          .prepare(
            "SELECT id FROM events WHERE run_id=? AND type='response.output_text.delta' ORDER BY id LIMIT 1",
          )
          .get(run)!.id,
      ) - 1;
    const replay = await fetch(url, {
      headers: { authorization: 'Bearer ' + token, 'last-event-id': String(after) },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(replay.status, 200);
    let last = after;
    const deltas: string[] = [];
    let terminal: RunEvent | undefined;
    for (const line of (await replay.text()).split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const event = JSON.parse(line.slice(6)) as RunEvent;
      assert.ok(event.id > last);
      last = event.id;
      if (event.type === 'response.output_text.delta') deltas.push(String(event.data.delta));
      if (event.type === 'response.completed') terminal = event;
    }
    assert.equal(terminal?.id, last);
    assert.equal(sha(deltas.join('')), sha(text));
    const final = terminal?.data.response as { output?: [{ content?: [{ text?: string }] }] };
    assert.equal(sha(final.output?.[0]?.content?.[0]?.text ?? ''), sha(text));
    assert.equal(model.calls, 1);
    return {
      completion_ms: completionMs,
      peak_node_response_bytes: queuePeak,
      paused_replay_budget: pausedBudget,
      ...(memory ? { memory } : {}),
    };
  } finally {
    profile?.dispose();
    produce.resolve();
    requests.forEach((request) => request.destroy());
    await s.cleanup();
  }
}

const samples = [];
for (let i = 0; i < trials; i++) samples.push(await trial());
console.log(JSON.stringify({ clients, chars: text.length, samples }));
