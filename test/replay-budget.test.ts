import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { get, type ClientRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { AbortableWait } from '../src/core/abortable-wait.js';
import type { RunEvent } from '../src/core/contracts.js';
import { Fault, sha } from '../src/core/util.js';
import { ReplayBudget, replayBudget } from '../src/gateway/replay-budget.js';
import { attachRunReplay } from '../src/gateway/run-replay.js';
import { makeBundle } from '../src/lang/bundle.js';
import {
  isOversizedEvent,
  markOversizedEvent,
  REPLAY_PAGE_BYTES,
} from '../src/store/event-replay-size.js';
import { agent, FixtureModel, principal, setup, token, waitFor } from './helpers.js';

const wait = <T>(value: Promise<T>) => new AbortableWait(value).wait(AbortSignal.timeout(8000));
const signal = new AbortController().signal;

test('large replay budgets isolate callers and do not block another fitting caller behind a full key', async () => {
  const budget = new ReplayBudget({ gateway: 16, subject: 8, waiters: 8, waitMs: 1000 });
  const slow = budget.reserve('slow', 8, signal);
  const healthy = budget.reserve('healthy', 8, signal);
  assert.equal(typeof slow, 'function');
  assert.equal(typeof healthy, 'function');
  const sameKey = budget.reserve('slow', 4, signal);
  const independent = budget.reserve('other', 4, signal);
  assert.deepEqual(budget.usage(), { bytes: 16, waiting: 2 });
  (await healthy)();
  const freeOther = await independent;
  assert.deepEqual(budget.usage(), { bytes: 12, waiting: 1 });
  (await slow)();
  const freeSlow = await sameKey;
  freeSlow();
  freeSlow();
  freeOther();
  assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
});

test('large replay cancellation and deadlines remove waiters and permit legal singletons', async () => {
  const budget = new ReplayBudget({ gateway: 16, subject: 8, waiters: 1, waitMs: 35 });
  const release = await budget.reserve('oversized', 20, signal);
  const ctl = new AbortController();
  const queued = budget.reserve('other', 4, ctl.signal);
  assert.throws(() => budget.reserve('third', 2, signal), { code: 'too_many_streams' });
  ctl.abort();
  await assert.rejects(Promise.resolve(queued), { code: 'cancelled' });
  const expires = budget.reserve('other', 4, signal);
  await assert.rejects(Promise.resolve(expires), { code: 'too_many_streams' });
  assert.deepEqual(budget.usage(), { bytes: 20, waiting: 0 });
  release();
  assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
});

test('wait slots are bounded by key and owner even when the owner rotates keys', async () => {
  const budget = new ReplayBudget({
    gateway: 16,
    subject: 8,
    waiters: 6,
    waitMs: 1000,
    subjectWaiters: 2,
    ownerWaiters: 4,
  });
  const held = await budget.reserve('holder', 16, signal);
  const one = new AbortController();
  const rest = new AbortController();
  const a1 = Promise.resolve(budget.reserve('a', 8, one.signal, undefined, 'tenant a'));
  const occupiers = [
    budget.reserve('a', 8, rest.signal, undefined, 'tenant a'),
    budget.reserve('b', 8, rest.signal, undefined, 'tenant a'),
    budget.reserve('b', 8, rest.signal, undefined, 'tenant a'),
  ].map((job) => Promise.resolve(job));
  assert.throws(() => budget.reserve('a', 8, signal, undefined, 'tenant a'), {
    code: 'too_many_streams',
  });
  assert.throws(() => budget.reserve('rotated key', 8, signal, undefined, 'tenant a'), {
    code: 'too_many_streams',
  });
  const peer = budget.reserve('peer', 8, signal, undefined, 'tenant b');
  assert.deepEqual(budget.usage(), { bytes: 16, waiting: 5 });
  one.abort();
  await assert.rejects(a1, { code: 'cancelled' });
  const rotated = Promise.resolve(
    budget.reserve('rotated key', 8, rest.signal, undefined, 'tenant a'),
  );
  assert.deepEqual(budget.usage(), { bytes: 16, waiting: 5 });
  rest.abort();
  for (const job of [...occupiers, rotated]) await assert.rejects(job, { code: 'cancelled' });
  held();
  (await peer)();
  assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
});

test('a full wait queue does not reject a different key that can send immediately', async () => {
  const budget = new ReplayBudget({
    gateway: 16,
    subject: 8,
    waiters: 2,
    waitMs: 1000,
    subjectWaiters: 2,
    ownerWaiters: 2,
  });
  const held = await budget.reserve('blocked key', 8, signal, undefined, 'tenant');
  const ctl = new AbortController();
  const blocked = Array.from({ length: 2 }, () =>
    Promise.resolve(budget.reserve('blocked key', 8, ctl.signal, undefined, 'tenant')),
  );
  assert.deepEqual(budget.usage(), { bytes: 8, waiting: 2 });
  const ready = budget.reserve('ready key', 8, signal, undefined, 'tenant');
  assert.equal(typeof ready, 'function');
  (await ready)();
  ctl.abort();
  for (const job of blocked) await assert.rejects(job, { code: 'cancelled' });
  held();
  assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
});

test('gateway pressure interrupts an idle lease, but cannot account those bytes until transport closes', async () => {
  const budget = new ReplayBudget({
    gateway: 12,
    subject: 8,
    waiters: 4,
    waitMs: 1000,
    pressureMs: 30,
  });
  const stopped = Promise.withResolvers<void>();
  let disconnects = 0;
  const stalled = await budget.reserve('stalled', 6, signal, {
    stalledSince: () => 0,
    disconnect: () => {
      disconnects++;
      stopped.resolve();
    },
  });
  const moving = await budget.reserve('moving', 6, signal, {
    stalledSince: () => performance.now(),
    disconnect: () => assert.fail('A progressing transport was interrupted'),
  });
  const next = budget.reserve('waiting', 6, signal);
  await wait(stopped.promise);
  assert.deepEqual(budget.usage(), { bytes: 12, waiting: 1 });
  await delay(80);
  assert.equal(disconnects, 1);
  assert.deepEqual(budget.usage(), { bytes: 12, waiting: 1 });
  stalled();
  (await next)();
  moving();
  assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
});

test('a just-displaced caller cannot take the last available budget before a new reader', async () => {
  const budget = new ReplayBudget({
    gateway: 16,
    subject: 8,
    waiters: 8,
    waitMs: 1000,
    pressureMs: 20,
    retryMs: 180,
  });
  const stopped = Promise.withResolvers<void>();
  const old = await budget.reserve('paused', 8, signal, {
    stalledSince: () => 0,
    disconnect: () => stopped.resolve(),
  });
  const other = await budget.reserve('other stalled', 8, signal);
  const first = budget.reserve('first reader', 8, signal);
  await wait(stopped.promise);
  old();
  (await first)();
  const again = budget.reserve('paused', 8, signal);
  assert.notEqual(typeof again, 'function');
  assert.deepEqual(budget.usage(), { bytes: 8, waiting: 1 });
  const ready = budget.reserve('later reader', 8, signal);
  assert.equal(typeof ready, 'function');
  (await ready)();
  assert.deepEqual(budget.usage(), { bytes: 8, waiting: 1 });
  // Expiration alone wakes the retry even if no writer completes in the meantime.
  (await wait(Promise.resolve(again)))();
  other();
  assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
});

for (const sameSubject of [true, false])
  test(`no pressure eviction for ${sameSubject ? 'only a caller cap' : 'a progressing writer'}`, async () => {
    const budget = new ReplayBudget({
      gateway: 8,
      subject: 8,
      waiters: 4,
      waitMs: 90,
      pressureMs: 20,
    });
    let disconnected = false;
    const release = await budget.reserve('holder', 8, signal, {
      stalledSince: () => (sameSubject ? 0 : performance.now()),
      disconnect: () => {
        disconnected = true;
      },
    });
    await assert.rejects(
      Promise.resolve(budget.reserve(sameSubject ? 'holder' : 'other', 6, signal)),
      { code: 'too_many_streams' },
    );
    assert.equal(disconnected, false);
    assert.deepEqual(budget.usage(), { bytes: 8, waiting: 0 });
    release();
  });

for (const allowed of [true, false])
  test(`budget wait rechecks access and the current page before materializing (allowed=${allowed})`, async () => {
    let bytes = 6 * 1024 * 1024;
    let reads = 0;
    let checks = 0;
    let cursor = 4;
    const store = {
      events: new EventEmitter(),
      planReplayHistory: () => ({ count: 1, more: false, bytes }),
      replayHistory: () => {
        reads++;
        assert.equal(replayBudget(store).usage().bytes, bytes);
        return {
          events: [{ id: 5, runId: 'resp_fixture', type: 'response.completed', time: 1, data: {} }],
          more: false,
        };
      },
    };
    const budget = replayBudget(store);
    const release = await budget.reserve('key', 8 * 1024 * 1024, signal);
    const result = Promise.withResolvers<void>();
    const transport = new Set<() => void>();
    attachRunReplay(
      store,
      'resp_fixture',
      {
        closed: false,
        backlog: () => 0,
        drained: async () => true,
        onClose: () => {},
        onTransportClose: (dispose) => {
          transport.add(dispose);
          return () => transport.delete(dispose);
        },
      },
      {
        subject: 'key',
        revalidate: () => {
          checks++;
          if (!allowed) throw new Fault('authorization_changed', 'Read revoked.', 403);
        },
        cursor: () => cursor,
        event: (event) => {
          cursor = event.id;
        },
        ready: () => result.resolve(),
        error: result.reject,
      },
    );
    assert.equal(budget.usage().waiting, 1);
    assert.equal(reads, 0);
    bytes = 9 * 1024 * 1024;
    release();
    if (allowed) await wait(result.promise);
    else await assert.rejects(wait(result.promise), { code: 'authorization_changed' });
    assert.equal(checks, 1);
    assert.equal(reads, allowed ? 1 : 0);
    assert.equal(cursor, allowed ? 5 : 4);
    assert.equal(transport.size, 0);
    assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
  });

test('a queued replay does not materialize the page and a different key can finish', async () => {
  const text = '\u0001'.repeat(990_000);
  const model = new FixtureModel();
  model.call = async (_agent, _messages, _signal, emit) => {
    model.calls++;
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
  const budget = replayBudget(s.store);
  try {
    s.store.publish('owner', makeBundle(agent()));
    const response = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'fixture',
    });
    assert.equal(response.statusCode, 200);
    const run = String(response.json().id);
    const terminal = Number(
      s.store
        .prepare("SELECT id FROM events WHERE run_id=? AND type='response.completed'")
        .get(run)!.id,
    );
    const read = s.store.replayHistory.bind(s.store);
    let materialized = 0;
    s.store.replayHistory = (...args) => {
      if (args[5] && args[5].bytes > 256 * 1024) materialized++;
      return read(...args);
    };
    const base = await s.listen();
    const url = base + '/v1/runs/' + run + '/events';
    const cursor = { 'last-event-id': String(terminal - 1) };
    const pause = () =>
      new Promise<ClientRequest>((resolve, reject) => {
        const request = get(
          url,
          {
            agent: false,
            headers: { authorization: 'Bearer ' + token, ...cursor },
          },
          (res) => {
            res.on('error', reject);
            if (res.statusCode !== 200) {
              reject(Error('Failed to open replay fixture'));
              return;
            }
            res.pause();
            res.socket.pause();
            resolve(request);
          },
        );
        request.on('error', reject);
        requests.push(request);
      });
    const first = await wait(pause());
    await waitFor(() => budget.usage().bytes > 5_000_000);
    assert.equal(materialized, 1);
    const queued = await wait(pause());
    await waitFor(() => budget.usage().waiting === 1);
    assert.equal(materialized, 1);
    assert.equal((await fetch(base + '/health')).status, 200);
    const key = s.auth.create(principal, 'independent reader', ['*'], ['read'], undefined, 'owner');
    const fast = await fetch(url, {
      headers: { authorization: 'Bearer ' + String(key.token), ...cursor },
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(fast.status, 200);
    const wire = await fast.text();
    const line = wire.split('\n').find((value) => value.startsWith('data: '))!;
    const event = JSON.parse(line.slice(6));
    assert.equal(event.id, terminal);
    assert.equal(event.type, 'response.completed');
    assert.equal(sha(event.data.response.output[0].content[0].text), sha(text));
    assert.equal(materialized, 2);
    assert.equal(budget.usage().waiting, 1);
    queued.destroy();
    await waitFor(() => budget.usage().waiting === 0);
    assert.equal(materialized, 2);
    assert.ok(budget.usage().bytes > 0);
    first.destroy();
    await waitFor(() => budget.usage().bytes === 0);
    assert.equal(model.calls, 1);
  } finally {
    requests.forEach((request) => request.destroy());
    await s.cleanup();
  }
});

test('native live size uses serialized UTF-8 and deferring a frame preserves startup order', async () => {
  const runId = 'resp_fixture';
  const event = (id: number, delta: string): RunEvent => ({
    id,
    runId,
    type: 'response.output_text.delta',
    time: 1,
    data: { delta },
  });
  const small = event(2, 'ok');
  const large = event(1, '\u4e2d'.repeat(REPLAY_PAGE_BYTES / 2));
  const bytes = Buffer.byteLength(JSON.stringify(large.data));
  assert.ok(JSON.stringify(large.data).length < REPLAY_PAGE_BYTES);
  assert.equal(markOversizedEvent(large, JSON.stringify(large.data)), large);
  assert.equal(isOversizedEvent(large), true);
  const atLimit = event(3, 'x'.repeat(REPLAY_PAGE_BYTES - JSON.stringify({ delta: '' }).length));
  assert.equal(isOversizedEvent(markOversizedEvent(atLimit, JSON.stringify(atLimit.data))), false);

  const observed: number[] = [],
    durable: RunEvent[] = [];
  const result = Promise.withResolvers<void>();
  const events = new EventEmitter();
  const budget = (after: number) => (after === 0 && durable.length ? bytes : 0);
  attachRunReplay(
    {
      events,
      planReplayHistory: (_run, after) => ({
        count: after === 0 ? durable.length : 0,
        more: false,
        bytes: budget(after),
      }),
      replayHistory: (_run, after) => ({
        events: durable.filter((e) => e.id > after),
        more: false,
      }),
    },
    runId,
    {
      closed: false,
      backlog: () => 0,
      drained: async () => true,
      onClose: () => {},
      onTransportClose: () => () => true,
    },
    {
      native: true,
      subject: 'key',
      revalidate: () => {},
      cursor: () => observed.at(-1) ?? 0,
      event: (e) => observed.push(e.id),
      ready: () => result.resolve(),
      error: result.reject,
    },
  );
  durable.push(large, small);
  events.emit(runId, large);
  events.emit(runId, small);
  assert.deepEqual(observed, []);
  await wait(result.promise);
  assert.deepEqual(observed, [1, 2]);
});

test('paused native live readers use the budget without delaying the run or an authorized peer', async () => {
  const text = '\u0001'.repeat(990_000);
  const entered = Promise.withResolvers<void>();
  const produce = Promise.withResolvers<void>();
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
  const budget = replayBudget(s.store);
  try {
    s.store.publish('owner', makeBundle(agent()));
    const submitted = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'fixture',
      background: true,
    });
    assert.equal(submitted.statusCode, 200);
    const run = String(submitted.json().id);
    await wait(entered.promise);
    const url = (await s.listen()) + '/v1/runs/' + run + '/events';
    const pause = () =>
      new Promise<void>((resolve, reject) => {
        const request = get(
          url,
          { agent: false, headers: { authorization: 'Bearer ' + token } },
          (res) => {
            res.on('error', reject);
            if (res.statusCode !== 200) return reject(Error('Failed to open live fixture'));
            res.pause();
            res.socket.pause();
            resolve();
          },
        );
        request.on('error', reject);
        requests.push(request);
      });
    await wait(Promise.all([pause(), pause()]));
    assert.deepEqual(budget.usage(), { bytes: 0, waiting: 0 });
    const key = s.auth.create(
      principal,
      'independent live reader',
      ['*'],
      ['read'],
      undefined,
      'owner',
    );
    const fast = await fetch(url, {
      headers: { authorization: 'Bearer ' + String(key.token) },
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(fast.status, 200);
    const wire = fast.text();
    produce.resolve();
    assert.equal((await wait(s.kernel.wait(run))).status, 'completed');
    await waitFor(() => budget.usage().waiting === 1);
    const frames = (await wire)
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as RunEvent);
    assert.ok(frames.every((e, i) => !i || e.id > frames[i - 1]!.id));
    assert.equal(
      sha(
        frames
          .filter((e) => e.type === 'response.output_text.delta')
          .map((e) => e.data.delta)
          .join(''),
      ),
      sha(text),
    );
    assert.equal(frames.at(-1)?.type, 'response.completed');
    assert.ok(budget.usage().bytes > 5_000_000);
    assert.equal(budget.usage().waiting, 1);
    requests.forEach((request) => request.destroy());
    await waitFor(() => budget.usage().bytes === 0 && budget.usage().waiting === 0);
    assert.equal(model.calls, 1);
  } finally {
    produce.resolve();
    requests.forEach((request) => request.destroy());
    await s.cleanup();
  }
});
