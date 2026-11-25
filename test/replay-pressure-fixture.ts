import assert from 'node:assert/strict';
import { get, type ClientRequest } from 'node:http';
import type { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { AbortableWait } from '../src/core/abortable-wait.js';
import { sha } from '../src/core/util.js';
import { replayBudget } from '../src/gateway/replay-budget.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, principal, setup, token, waitFor } from './helpers.js';

const text = '\u0001'.repeat(990_000);
const wait = <T>(p: Promise<T>) => new AbortableWait(p).wait(AbortSignal.timeout(10_000));

/** Starts five stalled keys and measures a normally reading sixth key against the same cursor. */
export async function replayPressureFixture() {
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
  const paused: ClientRequest[] = [];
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
      if (typeof fixture === 'string' && res.socket) sockets.set(fixture, res.socket);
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
        paused.push(request);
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
    const start = performance.now();
    const result = await read(token);
    const elapsedMs = performance.now() - start;
    const dropped = [...sockets.entries()].filter(([, socket]) => socket.destroyed);
    paused.forEach((request) => request.destroy());
    await waitFor(() => budget.usage().bytes === 0 && budget.usage().waiting === 0);
    // A displaced reader still uses the previous complete ID, not the partial frame's ID.
    assert.equal(await read(keys[Number(dropped[0]?.[0] ?? 0)]!), 'completed');
    assert.equal(model.calls, 1);
    return {
      held_bytes: bytes * count,
      stalled_keys: count,
      result,
      elapsed_ms: elapsedMs,
      dropped: dropped.length,
    };
  } finally {
    paused.forEach((request) => request.destroy());
    await s.cleanup();
  }
}
