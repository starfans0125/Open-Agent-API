import assert from 'node:assert/strict';
import { get, type ClientRequest } from 'node:http';
import type { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { AbortableWait } from '../src/core/abortable-wait.js';
import { sha } from '../src/core/util.js';
import { replayBudget } from '../src/gateway/replay-budget.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, principal, setup, token, waitFor } from './helpers.js';

const text = '\u0001'.repeat(990_000);
const wait = <T>(p: Promise<T>) => new AbortableWait(p).wait(AbortSignal.timeout(10_000));

type PressureFixture = {
  bytes: number;
  keys: string[];
  sockets: Map<string, Socket>;
  budget: ReturnType<typeof replayBudget>;
  read: (key: string) => Promise<'completed' | 'capacity'>;
  pause: (key: string, index: number) => Promise<void>;
  reader: (index: number) => string;
  onDisconnect: (onClose?: (index: number) => void) => void;
  stop: () => Promise<void>;
};

async function withPressureFixture<T>(exercise: (fixture: PressureFixture) => Promise<T>) {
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
  const sockets = new Map<string, Socket>();
  const paused = new Map<number, ClientRequest>();
  let onClose: ((index: number) => void) | undefined;
  const budget = replayBudget(s.store);
  try {
    s.store.publish('owner', makeBundle(agent()));
    const response = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'fixture',
    });
    assert.equal(response.statusCode, 200);
    const run = String(response.json().id);
    const row = s.store
      .prepare(
        "SELECT id,length(CAST(payload AS BLOB)) AS bytes FROM events WHERE run_id=? AND type='response.completed'",
      )
      .get(run)!;
    const id = Number(row.id);
    const bytes = Number(row.bytes);
    const count = Math.floor((32 * 1024 * 1024) / bytes);
    assert.equal(count, 5);
    s.app.server.prependListener('request', (req, res) => {
      const fixture = req.headers['x-fixture-stalled'];
      if (typeof fixture !== 'string' || !res.socket) return;
      sockets.set(fixture, res.socket);
      res.socket.once('close', () => onClose?.(Number(fixture)));
    });
    const base = await s.listen();
    const url = base + '/v1/runs/' + run + '/events';
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const cursor = { 'last-event-id': String(id - 1) };
    const keys = Array.from({ length: count }, (_, i) =>
      String(
        s.auth.create(principal, `pressure fixture ${i}`, ['*'], ['read'], undefined, 'owner')
          .token,
      ),
    );
    const pause = (key: string, index: number) =>
      new Promise<void>((resolve, reject) => {
        const request = get(
          url,
          {
            agent: false,
            headers: {
              authorization: 'Bearer ' + key,
              ...cursor,
              'x-fixture-stalled': String(index),
            },
          },
          (res) => {
            res.on('error', reject);
            if (res.statusCode !== 200) return reject(Error('Fixture replay did not open'));
            res.pause();
            res.socket.pause();
            resolve();
          },
        );
        request.on('error', reject);
        paused.set(index, request);
        request.once('close', () => {
          if (paused.get(index) === request) paused.delete(index);
        });
      });
    await wait(Promise.all(keys.map(pause)));
    await waitFor(() => budget.usage().bytes === bytes * count);

    const read = async (key: string) => {
      const resumed = await fetch(url, {
        headers: { authorization: 'Bearer ' + key, ...cursor },
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(resumed.status, 200);
      const wire = await resumed.text();
      const error = /"code":"too_many_streams"/.test(wire);
      if (error) {
        assert.doesNotMatch(wire, /event: response.completed/);
        return 'capacity' as const;
      }
      const line = wire.split('\n').find((entry) => entry.startsWith('data: '))!;
      const event = JSON.parse(line.slice(6));
      assert.equal(event.id, id);
      assert.equal(event.type, 'response.completed');
      assert.equal(sha(event.data.response.output[0].content[0].text), sha(text));
      return 'completed' as const;
    };
    const stop = async () => {
      onClose = undefined;
      paused.forEach((request) => request.destroy());
      await waitFor(() => budget.usage().bytes === 0 && budget.usage().waiting === 0);
    };
    const outcome = await exercise({
      bytes,
      keys,
      sockets,
      budget,
      read,
      pause: (key, index) => {
        paused.get(index)?.destroy();
        return pause(key, index);
      },
      reader: (index) =>
        String(
          s.auth.create(principal, `fast fixture ${index}`, ['*'], ['read'], undefined, 'owner')
            .token,
        ),
      onDisconnect: (callback) => {
        onClose = callback;
      },
      stop,
    });
    assert.equal(model.calls, 1);
    return outcome;
  } finally {
    onClose = undefined;
    paused.forEach((request) => request.destroy());
    await s.cleanup();
  }
}

/** Starts five stalled keys and measures a normally reading sixth key against the same cursor. */
export const replayPressureFixture = () =>
  withPressureFixture(async ({ bytes, keys, sockets, read, stop }) => {
    const start = performance.now();
    const result = await read(token);
    const elapsedMs = performance.now() - start;
    const dropped = [...sockets.entries()].filter(([, socket]) => socket.destroyed);
    await stop();
    // A displaced reader still uses the previous complete ID, not the partial frame's ID.
    assert.equal(await read(keys[Number(dropped[0]?.[0] ?? 0)]!), 'completed');
    return {
      held_bytes: bytes * keys.length,
      stalled_keys: keys.length,
      result,
      elapsed_ms: elapsedMs,
      dropped: dropped.length,
    };
  });

/** Reconnect pressure victims promptly while independent fast readers arrive in waves. */
export const replayMixedFixture = (
  schedule = [0, 0, 0, 1950, 1950, 3900, 3900, 5850, 5850, 7800, 7800, 9750, 9750, 11700, 11700],
) =>
  withPressureFixture(async (f) => {
    const attempts = f.keys.map(() => 0);
    const retries: Promise<void>[] = [];
    const readers = [0, 1, 2].map(f.reader);
    let running = true;
    let failedRetries = 0;
    f.onDisconnect((index) => {
      attempts[index]!++;
      retries.push(
        f.pause(f.keys[index]!, index).catch(() => {
          if (running) failedRetries++;
        }),
      );
    });
    const readings = await Promise.all(
      schedule.map(async (at, index) => {
        await delay(at);
        const start = performance.now();
        const reader = index % readers.length;
        const result = await f.read(readers[reader]!);
        return { reader, at_ms: at, elapsed_ms: performance.now() - start, result };
      }),
    );
    running = false;
    await f.stop();
    await Promise.allSettled(retries);
    assert.equal(failedRetries, 0);
    const successful = readings.filter((r) => r.result === 'completed');
    const times = successful.map((r) => r.elapsed_ms).sort((a, b) => a - b);
    // The same exact cursor remains usable after this contention exercise.
    assert.equal(await f.read(f.keys[0]!), 'completed');
    return {
      completed: successful.length,
      completed_per_fast_key: readers.map(
        (_, index) => successful.filter((r) => r.reader === index).length,
      ),
      capacity_errors: readings.length - successful.length,
      under_200ms: times.filter((ms) => ms < 200).length,
      p95_ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
      reconnects: retries.length,
      reconnects_per_stalled_key: attempts,
      readings,
    };
  });
