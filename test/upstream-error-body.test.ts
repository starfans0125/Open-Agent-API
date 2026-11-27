import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { providerSchema, workerSchema } from '../src/config/config.js';
import { upstreamFault } from '../src/providers/upstream-errors.js';
import { probeProvider } from '../src/providers/provider-status.js';
import { OpenAIModel, AnthropicModel, GeminiModel } from '../src/providers/models.js';
import { runA2A, probeA2A } from '../src/engines/a2a.js';
import { runAdapter } from '../src/engines/adapter.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, setup } from './helpers.js';

const cfg = providerSchema.parse({
  kind: 'openai-responses',
  baseUrl: 'https://fixture.invalid/v1',
  apiKeyEnv: 'UNUSED',
});
const kinds = ['openai-responses', 'anthropic-messages', 'gemini-generate'] as const;
function nativeDriver(kind: (typeof kinds)[number], timeoutMs = cfg.timeoutMs) {
  const config = { ...cfg, kind, timeoutMs };
  return kind === 'anthropic-messages'
    ? new AnthropicModel(config, 'fixture')
    : kind === 'gemini-generate'
      ? new GeminiModel(config, 'fixture')
      : new OpenAIModel(config, 'fixture');
}
// Neither EOF nor acknowledgement is available until the test explicitly releases the source.
function held(status: number, ...parts: Uint8Array[]) {
  const cleanup = Promise.withResolvers<void>(),
    idle = Promise.withResolvers<void>();
  let c!: ReadableStreamDefaultController<Uint8Array>,
    reads = 0,
    cancels = 0,
    released = false;
  const body = new ReadableStream<Uint8Array>(
    {
      start(ctrl) {
        c = ctrl;
      },
      pull(ctrl) {
        const bytes = parts[reads++];
        if (bytes) ctrl.enqueue(bytes);
        else idle.resolve();
      },
      cancel() {
        cancels++;
        return cleanup.promise;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    response: new Response(body, { status }),
    body,
    waiting: idle.promise,
    reads: () => reads,
    cancels: () => cancels,
    release() {
      if (released) return;
      released = true;
      if (!cancels) c.close();
      cleanup.resolve();
    },
  };
}

async function beforeCleanup<T>(src: ReturnType<typeof held>, task: Promise<T>): Promise<T> {
  let settled = false;
  const observed = task.finally(() => {
    settled = true;
  });
  void observed.catch(() => {});
  try {
    await tick();
    assert.ok(settled, 'Result must settle before EOF or cleanup acknowledgement');
    assert.equal(src.cancels(), 1);
    assert.equal(src.body.locked, false);
    return await observed;
  } finally {
    src.release();
    await observed.catch(() => {});
  }
}

for (const [status, code] of [
  [401, 'upstream_auth_failed'],
  [403, 'upstream_auth_failed'],
  [404, 'upstream_model_not_found'],
  [429, 'upstream_rate_limited'],
  [503, 'upstream_failed'],
] as const) {
  test(`HTTP ${status} does not wait for an unused body or its cleanup receipt`, async () => {
    const src = held(status);
    const error = await beforeCleanup(src, upstreamFault('fixture', cfg, src.response, 'fixture'));
    assert.equal(error.code, code);
    assert.equal(src.reads(), 0);
  });
}

test('the last byte of a 4 KiB diagnostic prefix can identify an incompatible field, without another read', async () => {
  const marker = 'stream_options',
    a = Buffer.from('x'.repeat(4096 - marker.length) + 'stream_'),
    b = Buffer.from('options');
  const src = held(400, a, b, Buffer.from('private trailing detail'));
  const error = await beforeCleanup(src, upstreamFault('fixture', cfg, src.response, 'fixture'));
  assert.equal(error.code, 'upstream_incompatible');
  assert.doesNotMatch(error.message, /private trailing/);
  assert.equal(src.reads(), 2);
});

test('the default optional diagnostic window ends at two seconds even for a long model timeout', async (t) => {
  const src = held(400, Buffer.from('private fixture')),
    model = 'fixture';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let code: string | undefined;
  const task = upstreamFault('fixture', cfg, src.response, model).then((e) => {
    code = e.code;
    assert.doesNotMatch(e.message, /private fixture/);
  });
  try {
    await src.waiting;
    t.mock.timers.tick(1999);
    await tick();
    assert.equal(code, undefined);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(code, 'upstream_failed');
    assert.equal(src.cancels(), 1);
    assert.equal(src.body.locked, false);
  } finally {
    src.release();
    await task;
    t.mock.timers.reset();
  }
});

test('native error hints count response-body bytes, not UTF-16 characters or entire fetch chunks', async () => {
  for (const offset of [4096, 4097]) {
    const marker = 'stream_options';
    const prefix = '界'.repeat(1360) + 'x'.repeat(offset - 4080 - marker.length) + marker;
    assert.equal(Buffer.byteLength(prefix), offset);
    const src = held(422, Buffer.from(prefix + ' private diagnostic'));
    const error = await beforeCleanup(src, upstreamFault('fixture', cfg, src.response, 'fixture'));
    assert.equal(error.code, offset === 4096 ? 'upstream_incompatible' : 'upstream_failed');
    assert.doesNotMatch(error.message, /private diagnostic/);
    assert.equal(src.reads(), 1);
  }
});

for (const kind of kinds) {
  test(`${kind} retains a timely HTTP rejection if optional diagnostics reach their deadline`, async (t) => {
    const src = held(400, Buffer.from('unsupported stream_options; private details'));
    t.mock.method(globalThis, 'fetch', async () => src.response);
    const driver = nativeDriver(kind, 50);
    const stop = new AbortController(),
      guard = setTimeout(() => {
        src.release();
        stop.abort();
      }, 2000);
    try {
      await assert.rejects(
        driver.call(agent(), [{ role: 'user', content: 'fixture' }], stop.signal, () => {}),
        { code: 'upstream_incompatible' },
      );
      assert.equal(src.cancels(), 1);
      assert.equal(src.body.locked, false);
    } finally {
      clearTimeout(guard);
      src.release();
    }
  });

  test(`caller cancellation interrupts the ${kind} error-body read without cleanup acknowledgement`, async (t) => {
    const src = held(422, Buffer.from('part'));
    t.mock.method(globalThis, 'fetch', async () => src.response);
    const driver = nativeDriver(kind);
    const stop = new AbortController();
    let error: string | undefined;
    const task = driver
      .call(agent(), [{ role: 'user', content: 'fixture' }], stop.signal, () => {})
      .catch((e) => {
        error = e.code;
      });
    try {
      await src.waiting;
      stop.abort();
      await tick();
      assert.equal(error, 'cancelled');
      assert.equal(src.body.locked, false);
      assert.equal(src.cancels(), 1);
    } finally {
      src.release();
      await task;
    }
  });
}

for (const kind of ['anthropic-messages', 'gemini-generate'] as const) {
  test(`${kind} still times out when even the rejected headers arrive after its deadline`, async (t) => {
    const src = held(401),
      stop = new AbortController(),
      guard = setTimeout(() => stop.abort(), 2000);
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      const signal = init.signal!;
      if (!signal.aborted)
        await new Promise<void>((ok) =>
          signal.addEventListener('abort', () => ok(), { once: true }),
        );
      return src.response;
    });
    try {
      await assert.rejects(
        nativeDriver(kind, 35).call(
          agent(),
          [{ role: 'user', content: 'fixture' }],
          stop.signal,
          () => {},
        ),
        { code: 'upstream_timeout' },
      );
      assert.equal(src.reads(), 0);
      assert.equal(src.cancels(), 1);
    } finally {
      clearTimeout(guard);
      src.release();
    }
  });
}

test('the gateway can take its existing fallback after one HTTP rejection while cleanup is still pending', async (t) => {
  const src = held(401);
  let requests = 0,
    expired = false;
  const routes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (u: RequestInfo | URL) => {
    assert.equal(String(u), 'https://fixture.invalid/v1/responses');
    requests++;
    return src.response;
  });
  const driver = nativeDriver('openai-responses');
  const s = await setup(
    new FixtureModel(async (a, messages, signal) => {
      routes.push(a.model);
      return a.model === 'backup'
        ? { text: 'healthy' }
        : await driver.call(a, messages, signal, () => {});
    }),
  );
  const guard = setTimeout(() => {
    expired = true;
    src.release();
  }, 5000);
  try {
    const a = agent({
      tools: [],
      allowGraph: false,
      routes: [
        { id: 'primary', provider: 'fixture', model: 'primary', priority: 0 },
        { id: 'backup', provider: 'fixture', model: 'backup', priority: 1 },
      ],
    });
    s.store.publish('owner', makeBundle(a));
    const r = await s.request('POST', '/v1/invoke', {
      agent: a.id,
      input: 'fixture',
      model: 'auto',
      background: true,
    });
    assert.ok(r.statusCode < 300, r.body);
    const end = await s.kernel.wait(r.json().id);
    assert.equal(end.status, 'completed', end.error?.code);
    assert.equal(end.route.id, 'backup');
    assert.equal(expired, false);
    assert.deepEqual(routes, ['primary', 'backup']);
    assert.equal(requests, 1);
    assert.deepEqual(s.store.steps(end.id), []);
    assert.equal(src.reads(), 0);
    assert.equal(src.cancels(), 1);
  } finally {
    clearTimeout(guard);
    src.release();
    await s.cleanup();
  }
});

test('unreadable optional diagnostics do not consume an existing reader or expose its contents', async () => {
  const response = new Response('private server diagnostic', { status: 400 }),
    reader = response.body!.getReader();
  try {
    const error = await upstreamFault('fixture', cfg, response, 'fixture');
    assert.equal(error.code, 'upstream_failed');
    assert.doesNotMatch(error.message, /private server/);
    assert.equal(response.body!.locked, true);
    assert.equal(
      new TextDecoder().decode((await reader.read()).value),
      'private server diagnostic',
    );
  } finally {
    reader.releaseLock();
  }
});

test('a disturbed body is not reinterpreted from its current position as a diagnostic prefix', async () => {
  const src = held(422, Buffer.from('already read'), Buffer.from('stream_options')),
    reader = src.body.getReader();
  try {
    await reader.read();
    reader.releaseLock();
    const error = await upstreamFault('fixture', cfg, src.response, 'fixture');
    assert.equal(error.code, 'upstream_failed');
    assert.equal(src.reads(), 1);
    assert.equal(src.cancels(), 1);
  } finally {
    src.release();
  }
});

test('a transport failure during a diagnostic retains observed evidence but never forwards the upstream text', async () => {
  let reads = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (reads++ === 0) c.enqueue(Buffer.from('unknown model: private fixture detail'));
        else c.error(new TypeError('private fixture transport detail'));
      },
    },
    { highWaterMark: 0 },
  );
  const error = await upstreamFault(
    'fixture',
    cfg,
    new Response(body, { status: 422 }),
    'selected',
  );
  assert.equal(error.code, 'upstream_model_not_found');
  assert.doesNotMatch(error.message, /private fixture/);
  assert.equal(body.locked, false);
});

const wc = workerSchema.parse({
  nodeId: 'local',
  dataDir: '.',
  adapters: {
    peer: { transport: 'a2a', enabled: true, url: 'https://fixture.invalid/rpc' },
    http: { transport: 'http', enabled: true, url: 'https://fixture.invalid/adapter' },
  },
});

test('an oversized catalog is reported at its original 1 MiB bound without waiting for cancellation', async (t) => {
  const src = held(200, Buffer.alloc(1_048_577));
  t.mock.method(globalThis, 'fetch', async () => src.response);
  const result = await beforeCleanup(src, probeProvider(cfg, {}, 5000));
  assert.deepEqual(result, { reachable: false, error: 'model list exceeds 1 MiB' });
  assert.equal(src.reads(), 1);
});

test('a complete 1 MiB model list is accepted, including its final model ID', async (t) => {
  const json = JSON.stringify({ data: [{ id: '模型' }] });
  const body = ' '.repeat(1_048_576 - Buffer.byteLength(json)) + json;
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  assert.deepEqual(await probeProvider(cfg, {}, 5000), {
    reachable: true,
    status: 200,
    models: ['模型'],
  });
});

test('a broken model-list body reports a connection failure even without an Error object', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(null);
          },
        }),
      ),
  );
  assert.deepEqual(await probeProvider(cfg, {}, 5000), {
    reachable: false,
    error: 'connection failed',
  });
});

test('a stalled model-list body respects the probe deadline even if transport cleanup has not completed', async (t) => {
  const src = held(200, Buffer.from('{"data":'));
  t.mock.method(globalThis, 'fetch', async () => src.response);
  let expired = false;
  const guard = setTimeout(() => {
    expired = true;
    src.release();
  }, 1500);
  try {
    assert.deepEqual(await probeProvider(cfg, {}, 40), { reachable: false, error: 'timeout' });
    assert.equal(expired, false);
    assert.equal(src.cancels(), 1);
    assert.equal(src.body.locked, false);
  } finally {
    clearTimeout(guard);
    src.release();
  }
});

test('a late successful model-list response releases its unread body rather than acquiring it after timeout', async (t) => {
  const src = held(200);
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const stop = init.signal!;
    if (!stop.aborted)
      await new Promise<void>((ok) => stop.addEventListener('abort', () => ok(), { once: true }));
    return src.response;
  });
  const guard = setTimeout(() => src.release(), 1500);
  try {
    assert.deepEqual(await probeProvider(cfg, {}, 35), { reachable: false, error: 'timeout' });
    assert.equal(src.reads(), 0);
    assert.equal(src.cancels(), 1);
    assert.equal(src.body.locked, false);
  } finally {
    clearTimeout(guard);
    src.release();
  }
});
for (const transport of ['a2a', 'http', 'probe'] as const) {
  test(`a known ${transport} HTTP error does not hold an execution or discovery slot for cleanup`, async (t) => {
    const src = held(401);
    let requests = 0;
    const fetch = async (u: RequestInfo | URL) => {
      assert.equal(new URL(String(u)).hostname, 'fixture.invalid');
      requests++;
      return src.response;
    };
    t.mock.method(globalThis, 'fetch', fetch);
    const signal = new AbortController().signal;
    const p =
      transport === 'a2a'
        ? runA2A(
            agent({ engine: 'adapter/peer' }),
            wc,
            'fixture',
            signal,
            async () => {},
            undefined,
            fetch,
          )
        : transport === 'http'
          ? runAdapter(
              agent({ engine: 'adapter/http' }),
              wc,
              '.',
              'fixture',
              { owner: 'o', digest: 'd', runId: 'r', sessionId: 's', files: [] },
              signal,
            )
          : probeProvider(cfg, {}, 5000);
    const result = await beforeCleanup<unknown>(
      src,
      p.catch((e) => ({ code: e.code, uncertain: e.uncertain })),
    );
    if (transport === 'probe') assert.deepEqual(result, { reachable: true, status: 401 });
    else
      assert.deepEqual(result, {
        code: transport === 'a2a' ? 'adapter_auth_required' : 'adapter_failed',
        uncertain: transport === 'a2a',
      });
    assert.equal(requests, 1);
    assert.equal(src.reads(), 0);
  });
}

test('A2A can try its existing fallback card URL before cleanup of the first 404 is acknowledged', async () => {
  const src = held(404),
    adapter = wc.adapters.peer!;
  assert.ok(adapter.transport === 'a2a');
  const seen: string[] = [];
  const task = probeA2A(adapter, async (u) => {
    const url = new URL(String(u));
    assert.equal(url.hostname, 'fixture.invalid');
    seen.push(url.pathname);
    return seen.length === 1 ? src.response : Response.json({ name: 'fixture' });
  });
  assert.equal((await beforeCleanup(src, task)).agent?.name, 'fixture');
  assert.deepEqual(seen, ['/.well-known/agent-card.json', '/.well-known/agent.json']);
  assert.equal(src.reads(), 0);
});

test('a rejected A2A lookup stays unknown without resending the original message or waiting for transport cleanup', async () => {
  const src = held(404),
    seen: string[] = [];
  const task = runA2A(
    agent({ engine: 'adapter/peer' }),
    wc,
    'fixture',
    new AbortController().signal,
    async () => {},
    undefined,
    async (u, init) => {
      assert.equal(new URL(String(u)).hostname, 'fixture.invalid');
      const { method, id } = JSON.parse(String(init?.body));
      seen.push(method);
      if (method === 'GetTask') return src.response;
      return new Response(
        'data: ' +
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { artifactUpdate: { taskId: 't', artifact: { parts: [{ text: 'partial' }] } } },
          }) +
          '\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  ).catch((e) => ({ code: e.code, uncertain: e.uncertain }));
  assert.deepEqual(await beforeCleanup(src, task), { code: 'native_incomplete', uncertain: true });
  assert.deepEqual(seen, ['SendStreamingMessage', 'GetTask']);
  assert.equal(src.reads(), 0);
});
