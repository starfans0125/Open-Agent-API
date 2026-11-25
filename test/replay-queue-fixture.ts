import assert from 'node:assert/strict';
import { get, type ClientRequest } from 'node:http';
import { AbortableWait } from '../src/core/abortable-wait.js';
import { sha } from '../src/core/util.js';
import { replayBudget } from '../src/gateway/replay-budget.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, principal, setup, waitFor } from './helpers.js';

const wait = <T>(p: Promise<T>) => new AbortableWait(p).wait(AbortSignal.timeout(8000));

/** Fill the metadata wait queue via real requests, without loading the pages under test. */
export async function replayQueueFixture() {
  const s = await setup();
  const budget = replayBudget(s.store);
  const requests: ClientRequest[] = [];
  let release: (() => void) | undefined;
  try {
    s.store.publish('owner', makeBundle(agent()));
    const started = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'fixture',
    });
    assert.equal(started.statusCode, 200);
    const run = String(started.json().id);
    const text = 'x\u4e2d\u{1f600}'.repeat(100_000);
    const event = s.store.emit(run, 'tool.progress', { text });
    const read = s.store.replayHistory.bind(s.store);
    let loaded = 0;
    s.store.replayHistory = (...args) => {
      if (args[5] && args[5].bytes > 256 * 1024) loaded++;
      return read(...args);
    };
    const base = await s.listen();
    assert.equal(new URL(base).hostname, '127.0.0.1');
    const url = base + '/v1/runs/' + run + '/events?after=' + String(event.id - 1);
    const keys = ['occupier 1', 'occupier 2', 'other caller'].map((name) =>
      String(s.auth.create(principal, name, ['*'], ['read'], undefined, 'owner').token),
    );
    // A deterministic budget holder: this fixture exercises metadata admission, not socket speed.
    release = await budget.reserve(
      'fixture writer',
      32 * 1024 * 1024,
      new AbortController().signal,
    );
    const open = (key: string, keepBody = false) => {
      const headers = Promise.withResolvers<void>();
      const body = Promise.withResolvers<string>();
      void body.promise.catch(() => {});
      const request = get(
        url,
        { agent: false, headers: { authorization: 'Bearer ' + key } },
        (res) => {
          if (res.statusCode !== 200) headers.reject(Error('Replay fixture failed to open'));
          else headers.resolve();
          const parts: Buffer[] = [];
          res.on('data', (part: Buffer) => {
            if (keepBody) parts.push(part);
          });
          res.on('end', () => body.resolve(Buffer.concat(parts).toString('utf8')));
          res.on('error', body.reject);
        },
      );
      request.on('error', (error) => {
        headers.reject(error);
        body.reject(error);
      });
      requests.push(request);
      return { headers: headers.promise, body: body.promise };
    };
    const occupiers = keys
      .slice(0, 2)
      .flatMap((key) => Array.from({ length: 64 }, () => open(key)));
    await wait(Promise.all(occupiers.map(({ headers }) => headers)));
    const waiting = budget.usage().waiting;
    const fresh = open(keys[2]!, true);
    await wait(fresh.headers);
    const admitted = budget.usage().waiting === waiting + 1;
    assert.equal(loaded, 0);
    requests.slice(0, occupiers.length).forEach((request) => request.destroy());
    await waitFor(() => budget.usage().waiting === (admitted ? 1 : 0));
    release();
    release = undefined;
    const wire = await wait(fresh.body);
    if (admitted) {
      const line = wire.split('\n').find((entry) => entry.startsWith('data: {'))!;
      const decoded = JSON.parse(line.slice(6));
      assert.equal(decoded.id, event.id);
      assert.equal(sha(decoded.data.text), sha(text));
      assert.equal(loaded, 1);
    } else {
      assert.match(wire, /"code":"too_many_streams"/);
      assert.doesNotMatch(wire, /event: tool\.progress/);
    }
    await waitFor(() => budget.usage().bytes === 0 && budget.usage().waiting === 0);
    return {
      occupier_attempts: occupiers.length,
      occupier_waiters: waiting,
      other_caller_admitted: admitted,
      pages_loaded: loaded,
    };
  } finally {
    requests.forEach((request) => request.destroy());
    release?.();
    await s.cleanup();
  }
}
