import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunEvent } from '../src/core/contracts.js';
import { sha } from '../src/core/util.js';
import { makeBundle } from '../src/lang/bundle.js';
import type { Projection } from '../src/store/output.js';
import { OutputProjectionCache } from '../src/store/output-projection-cache.js';
import { agent, FixtureModel, secondToken, setup, token, waitFor } from './helpers.js';

const view = (text: string, baseline = '[]'): Projection => ({
  baseline,
  messages: [{ id: 'msg', text, status: 'completed' }],
  updatedAt: 1,
  cursor: 2,
  base: 0,
});

test('projection bytes include baseline and text; delete, replacement and clear restore space', () => {
  const cache = new OutputProjectionCache(1_000, 10);
  const light = view('x'.repeat(185));
  const large = view('\u4e2d'.repeat(200), 'a'.repeat(250));
  cache.set('a', light);
  cache.set('b', light);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('b'), light);
  cache.set('b', large, true);
  assert.equal(cache.get('b'), undefined, 'an oversized replacement cannot leave a stale entry');
  cache.set('a', light, true);
  cache.set('b', light);
  assert.equal(cache.get('b'), undefined, 'a read cannot displace an active writer');
  cache.delete('a');
  cache.set('b', light, true);
  assert.equal(cache.get('b'), light);
  cache.clear();
  cache.set('a', light);
  assert.equal(cache.get('a'), light);
});

test('projection eviction prefers readers, bounds entry count, and can retire an active slot', () => {
  const cache = new OutputProjectionCache(20_000, 2);
  const value = view('short fixture');
  cache.set('a', value, true);
  cache.set('b', value);
  cache.set('c', value);
  assert.equal(cache.get('a'), value);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), value);
  cache.set('b', value, true);
  assert.equal(cache.get('c'), undefined);
  cache.set('c', value);
  assert.equal(cache.get('c'), undefined);
  cache.set('d', value, true);
  assert.equal(cache.get('a'), undefined, 'writers are also evictable under hard pressure');
  cache.set('d', value);
  cache.set('e', value);
  assert.equal(cache.get('d'), undefined, 'a finished writer becomes an ordinary reader entry');
  assert.equal(cache.get('b'), value);
  assert.equal(cache.get('e'), value);
});

test('large output eviction preserves authorized readback, SSE cursors and ongoing writers', async (t) => {
  const answer = (n: number) => n + 'x\u4e2d\u{1f600}\n"\\\u0001'.repeat(123_000);
  const tail = '\nWriter continued.';
  const finish = Promise.withResolvers<void>();
  const driver = new FixtureModel();
  driver.call = async (_agent, _messages, _signal, emit) => {
    const number = ++driver.calls;
    const first = answer(number);
    emit(first);
    if (number === 1) {
      await finish.promise;
      emit(tail);
    }
    return {
      text: first + (number === 1 ? tail : ''),
      calls: [],
      finish: 'stop',
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
    };
  };
  const s = await setup(driver);
  try {
    s.store.publish('owner', makeBundle(agent()));
    const submit = async () => {
      const response = await s.request('POST', '/v1/responses', {
        model: 'agent/test',
        input: 'fixture',
        background: true,
      });
      assert.equal(response.statusCode, 200);
      return String(response.json().id);
    };
    const active = await submit();
    const delta = s.store.prepare(
      "SELECT id FROM events WHERE run_id=? AND type='response.output_text.delta' ORDER BY id LIMIT 1",
    );
    await waitFor(() => Boolean(delta.get(active)));
    const completed: string[] = [];
    for (let i = 0; i < 9; i++) {
      const id = await submit();
      assert.equal((await s.kernel.wait(id)).status, 'completed');
      completed.push(id);
    }
    const prepare = s.store.prepare.bind(s.store);
    let replays = 0;
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (sql === 'SELECT cursor,payload FROM run_output_baselines WHERE run_id=?') replays++;
      return prepare(sql);
    });
    const old = completed[0]!;
    assert.equal(
      (await s.request('GET', '/v1/responses/' + old, undefined, secondToken)).statusCode,
      404,
    );
    assert.equal(replays, 0);
    const original = await s.request('GET', '/v1/responses/' + old);
    assert.equal(original.statusCode, 200);
    assert.equal(sha(original.json().output[0].content[0].text), sha(answer(2)));
    assert.equal(replays, 1, 'the old projection was evicted and reconstructed');
    const current = await s.request('GET', '/v1/responses/' + active);
    assert.equal(current.statusCode, 200);
    assert.equal(sha(current.json().output[0].content[0].text), sha(answer(1)));
    assert.equal(replays, 1, 'completed reads cannot evict the active projection');
    s.store.forgetRunCaches([active]);
    finish.resolve();
    const status = s.store.prepare('SELECT status FROM runs WHERE id=?');
    await waitFor(() => status.get(active)?.status === 'completed');
    assert.equal(replays, 2, 'a resumed write reconstructs the missing projection');
    const done = await s.kernel.wait(active);
    assert.equal(done.status, 'completed');
    assert.equal(sha(done.output[0]!.text), sha(answer(1) + tail));
    const cursor = Number(delta.get(old)!.id) - 1;
    const replay = await s.request('GET', '/v1/runs/' + old + '/events', undefined, token, {
      'last-event-id': String(cursor),
    });
    assert.equal(replay.statusCode, 200);
    const events = replay.body
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as RunEvent);
    assert.deepEqual(events, s.store.history(old, cursor));
    assert.equal(events.at(-1)?.type, 'response.completed');
    assert.equal(driver.calls, 10);
  } finally {
    finish.resolve();
    await s.cleanup();
  }
});
