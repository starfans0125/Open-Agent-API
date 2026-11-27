import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { GatewayClient } from '../src/client/client.js';

const origin = 'https://fixture.invalid';
function gateway(
  t: TestContext,
  reply: (url: URL, init: RequestInit) => Response | Promise<Response>,
) {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (u: RequestInfo | URL, init: RequestInit) => {
    const url = new URL(String(u));
    assert.equal(url.origin, origin);
    requests++;
    return reply(url, init);
  });
  return { client: new GatewayClient(origin, 'fixture-only'), requests: () => requests };
}

// Keep reusing an offset view. Only bytes observed before the next pull belong to this read.
function reused(bytes: Buffer, width: number | number[], status = 200, declared?: number) {
  const widths = typeof width === 'number' ? [width] : width;
  const scratch = Buffer.alloc(Math.max(...widths) + 6, 0xe1);
  let pos = 0,
    part = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (pos === bytes.length) {
          scratch.fill(0x9f);
          c.close();
          return;
        }
        const n = Math.min(widths[part++ % widths.length]!, bytes.length - pos);
        scratch.fill(0xee);
        scratch.set(bytes.subarray(pos, pos + n), 3);
        pos += n;
        c.enqueue(scratch.subarray(3, 3 + n));
      },
    },
    { highWaterMark: 0 },
  );
  return {
    response: new Response(body, {
      status,
      headers: declared === undefined ? {} : { 'Content-Length': String(declared) },
    }),
    scratch,
    body,
  };
}
function held(parts: Uint8Array[], headers?: Record<string, string>, onCancel?: () => void) {
  const ack = Promise.withResolvers<void>(),
    idle = Promise.withResolvers<void>();
  let c!: ReadableStreamDefaultController<Uint8Array>,
    reads = 0,
    cancels = 0,
    ended = false;
  const body = new ReadableStream<Uint8Array>(
    {
      start(s) {
        c = s;
      },
      pull(s) {
        const b = parts[reads++];
        if (b) s.enqueue(b);
        else idle.resolve();
      },
      cancel() {
        cancels++;
        onCancel?.();
        return ack.promise;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    response: new Response(body, { headers }),
    body,
    idle: idle.promise,
    reads: () => reads,
    cancels: () => cancels,
    release() {
      if (ended) return;
      ended = true;
      if (!cancels) c.close();
      ack.resolve();
    },
  };
}

test('downloads preserve each observed range and return only detached file bytes', async (t) => {
  const expected = Buffer.from([0x00, 0xff, 0x80, 65, 66, 67, 0, 6, 3, 4, 9]),
    src = reused(expected, 3);
  const { client, requests } = gateway(t, () => src.response);
  const out = await client.download('fixture', {}, expected.length);
  assert.deepEqual(out, expected);
  assert.equal(out.byteOffset, 0);
  assert.equal(out.buffer.byteLength, out.length);
  src.scratch.fill(0);
  assert.deepEqual(out, expected);
  out[0] = 42;
  assert.ok(src.scratch.every((n) => n === 0));
  assert.equal(src.body.locked, false);
  assert.equal(requests(), 1);
});

test('the read that admits a byte also copies it before a later microtask can change the view', async (t) => {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  const waiting = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>(
    {
      start(ctrl) {
        c = ctrl;
      },
      pull() {
        waiting.resolve();
      },
    },
    { highWaterMark: 0 },
  );
  const { client } = gateway(t, () => new Response(body)),
    task = client.download('fixture', {}, 3);
  await waiting.promise;
  const view = Buffer.from('ABC');
  c.enqueue(view);
  queueMicrotask(() => {
    view.fill(88);
    c.close();
  });
  assert.equal((await task).toString(), 'ABC');
  assert.equal(body.locked, false);
});

test('JSON, gateway errors, metadata and skill files share the same byte ownership contract', async (t) => {
  const json = { result: 'observed', label: '边界' },
    metadata = Buffer.from('{"stable":true}'),
    skill = Buffer.from([0, 255, 17, 0]);
  const { client, requests } = gateway(t, (url) => {
    switch (url.pathname) {
      case '/json':
        return reused(Buffer.from(JSON.stringify(json)), 2).response;
      case '/v1/catalog/agent/content':
        return reused(metadata, 3).response;
      case '/v1/catalog/skill/content':
        return reused(skill, 1).response;
      default:
        return reused(
          Buffer.from(
            JSON.stringify({ error: { code: 'file_not_found', message: 'fixture error' } }),
          ),
          2,
          404,
        ).response;
    }
  });
  assert.deepEqual(await client.request('GET', '/json'), json);
  assert.deepEqual(await client.agentMetadata('agent/example', 'v', {}, metadata.length), metadata);
  assert.deepEqual(await client.skillFile('agent/example', 'v', 'notes', 'a.bin'), skill);
  await assert.rejects(client.download('missing', {}, 1), {
    code: 'file_not_found',
    status: 404,
    message: 'fixture error',
  });
  assert.equal(requests(), 4);
});

for (const header of [false, true]) {
  test(`the ${header ? 'declared' : 'observed'} download limit does not wait for cleanup or become a late cancellation`, async (t) => {
    const stop = new AbortController();
    const src = held(
      [Uint8Array.of(1, 2, 3), Uint8Array.of(4)],
      { 'content-length': header ? '4' : '1' },
      () => stop.abort(),
    );
    const { client, requests } = gateway(t, () => src.response);
    let code: string | undefined;
    const task = client.download('file', { signal: stop.signal }, 3).catch((e) => {
      code = e.code;
    });
    try {
      await tick();
      assert.equal(code, 'gateway_response_too_large');
      assert.equal(src.reads(), header ? 0 : 2);
      assert.equal(src.cancels(), 1);
      assert.equal(src.body.locked, false);
      assert.equal(requests(), 1);
    } finally {
      src.release();
      await task;
    }
  });
}

test('an exact byte count is not EOF, and an incomplete POST is never retried or returned as success', async (t) => {
  const completed = Buffer.from('{"accepted":true}'),
    src = held([completed], { 'content-length': String(completed.length) });
  const stop = new AbortController(),
    { client, requests } = gateway(t, (_url, init) => {
      assert.equal(init.method, 'POST');
      assert.equal(new Headers(init.headers).get('Idempotency-Key'), 'original-attempt');
      return src.response;
    });
  let code: string | undefined,
    detail = '';
  const task = client
    .request(
      'POST',
      '/v1/invoke',
      { agent: 'fixture' },
      { signal: stop.signal, idempotencyKey: 'original-attempt' },
    )
    .then(
      () => {
        code = 'success';
      },
      (e) => {
        code = e.code;
        detail = e.message;
      },
    );
  try {
    await src.idle;
    assert.equal(code, undefined);
    stop.abort();
    await tick();
    assert.equal(code, 'request_cancelled');
    assert.match(detail, /same idempotency key/i);
    assert.equal(src.body.locked, false);
    assert.equal(src.cancels(), 1);
    assert.equal(requests(), 1);
  } finally {
    src.release();
    await task;
  }
});

test('an unfinished body observes the client deadline, even when transport cleanup also cancels the caller', async (t) => {
  const caller = new AbortController(),
    src = held([Uint8Array.of(1)], undefined, () => caller.abort());
  const { client } = gateway(t, () => src.response);
  let watch = false;
  const guard = setTimeout(() => {
    watch = true;
    src.release();
  }, 1500);
  try {
    await assert.rejects(client.download('file', { timeoutMs: 40, signal: caller.signal }, 8), {
      code: 'gateway_timeout',
      status: 504,
    });
    assert.equal(watch, false);
    assert.equal(src.cancels(), 1);
    assert.equal(src.body.locked, false);
  } finally {
    clearTimeout(guard);
    src.release();
  }
});

test('a pre-cancelled caller is not handed to fetch; a response arriving after cancellation is released unread', async (t) => {
  const started = Promise.withResolvers<void>(),
    reply = Promise.withResolvers<Response>(),
    src = held([], { 'content-length': '99' });
  const { client, requests } = gateway(t, () => {
    started.resolve();
    return reply.promise;
  });
  const stop = new AbortController();
  try {
    const pending = client.download('file', { signal: stop.signal }, 8);
    await started.promise;
    stop.abort();
    reply.resolve(src.response);
    let code: string | undefined;
    const caught = pending.catch((e) => {
      code = e.code;
    });
    try {
      await tick();
      assert.equal(code, 'request_cancelled');
      assert.equal(src.cancels(), 1);
      assert.equal(src.reads(), 0);
    } finally {
      src.release();
      await caught;
    }
    await assert.rejects(client.download('file', { signal: stop.signal }, 8), {
      code: 'request_cancelled',
    });
    assert.equal(requests(), 1);
  } finally {
    src.release();
  }
});

test('understated or absent length never truncates an admitted body; empty downloads need no capacity', async (t) => {
  const replies = [
    new Response(Buffer.from('abcdef'), { headers: { 'content-length': '2' } }),
    new Response(null),
    new Response(Uint8Array.of(1)),
  ];
  const { client } = gateway(t, () => replies.shift()!);
  assert.equal((await client.download('file', {}, 6)).toString(), 'abcdef');
  assert.deepEqual(await client.download('empty', {}, 0), Buffer.alloc(0));
  await assert.rejects(client.download('nonempty', {}, 0), { code: 'gateway_response_too_large' });
});

test('fragmented 64 KiB error bodies remain distinct from the success limit and never return a partial gateway error', async (t) => {
  const msg = JSON.stringify({ error: { code: 'example', message: 'known' } }),
    at = Buffer.from(msg.padEnd(65536)),
    over = Buffer.concat([at, Uint8Array.of(32)]);
  const replies = [reused(at, 333, 409).response, reused(over, 333, 409).response];
  const { client } = gateway(t, () => replies.shift()!);
  await assert.rejects(client.download('f', {}, 0), {
    code: 'example',
    status: 409,
    message: 'known',
  });
  await assert.rejects(client.download('f', {}, 0), {
    code: 'gateway_response_too_large',
    status: 502,
  });
});

test('broken bodies preserve a known HTTP refusal but never certify partial details or a successful response', async (t) => {
  const { client, requests } = gateway(t, (url) => {
    let n = 0;
    const rejected = url.pathname === '/refused';
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(c) {
            if (!n++)
              c.enqueue(Buffer.from('{"error":{"code":"partial","message":"unconfirmed"}}'));
            else c.error(new TypeError('disconnected'));
          },
        },
        { highWaterMark: 0 },
      ),
      { status: rejected ? 403 : 200 },
    );
  });
  await assert.rejects(
    client.request('POST', '/json', {}, { idempotencyKey: 'same-attempt' }),
    (e) =>
      e instanceof Error &&
      'code' in e &&
      e.code === 'invalid_gateway_response' &&
      /same idempotency key/i.test(e.message),
  );
  await assert.rejects(client.download('file'), { code: 'invalid_gateway_response', status: 502 });
  await assert.rejects(client.request('GET', '/refused'), {
    code: 'gateway_error',
    status: 403,
    message: 'Gateway returned HTTP 403',
  });
  assert.equal(requests(), 3);
});

test('the caller cannot mistake a locked or already consumed response for a complete file', async (t) => {
  const a = held([Buffer.from('first'), Buffer.from('tail')]),
    b = held([Buffer.from('foreign')]);
  const first = a.body.getReader();
  await first.read();
  first.releaseLock();
  const other = b.body.getReader();
  const list = [a.response, b.response],
    { client } = gateway(t, () => list.shift()!);
  try {
    await assert.rejects(client.download('used'), { code: 'invalid_gateway_response' });
    assert.equal(a.reads(), 1);
    assert.equal(a.cancels(), 1);
    await assert.rejects(client.download('locked'), { code: 'invalid_gateway_response' });
    assert.equal(b.cancels(), 0);
    assert.equal(b.body.locked, true);
    assert.equal(new TextDecoder().decode((await other.read()).value), 'foreign');
  } finally {
    a.release();
    b.release();
    other.releaseLock();
  }
});

test('a byte budget must be a non-negative safe integer before any request leaves the client', async (t) => {
  const { client, requests } = gateway(t, () => new Response('ok'));
  for (const n of [-1, 0.25, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(client.download('f', {}, n), { code: 'invalid_request' });
    await assert.rejects(client.agentMetadata('a', 'v', {}, n), { code: 'invalid_request' });
  }
  assert.equal(requests(), 0);
  assert.equal((await client.download('f', {}, Number.MAX_SAFE_INTEGER)).toString(), 'ok');
});

test('settling a response clears its own deadline and invalid deadlines never reach the transport', async (t) => {
  let observed: AbortSignal | undefined;
  const { client, requests } = gateway(t, (_u, i) => {
    observed = i.signal!;
    return new Response('ok');
  });
  for (const timeoutMs of [-1, 0.5, NaN, Infinity, 2_147_483_648])
    await assert.rejects(client.download('fixture', { timeoutMs }), { code: 'invalid_request' });
  assert.equal(requests(), 0);
  assert.equal((await client.download('fixture', { timeoutMs: 30 })).toString(), 'ok');
  await sleep(65);
  assert.equal(observed?.aborted, false);
  assert.equal(requests(), 1);
});

test('block storage grows with received bytes, not with a large length hint or the number of fragments', async (t) => {
  const payload = Buffer.alloc(4096, 97),
    first = reused(payload, 1),
    idle = held([Uint8Array.of(9)], { 'content-length': String(8 * 1024 * 1024) });
  const list = [first.response, idle.response],
    { client } = gateway(t, () => list.shift()!);
  const alloc = Buffer.allocUnsafeSlow,
    allocations: number[] = [];
  t.mock.method(Buffer, 'allocUnsafeSlow', (size: number) => {
    allocations.push(size);
    return alloc(size);
  });
  assert.deepEqual(await client.download('tiny-reads', {}, payload.length), payload);
  assert.ok(allocations.length > 0);
  assert.ok(allocations.length < 64, 'Must not retain a buffer per byte');
  assert.ok(allocations.every((n) => n <= payload.length));
  allocations.length = 0;
  const stop = new AbortController();
  const task = client.download('claim', { signal: stop.signal }).catch((e) => e.code);
  try {
    await idle.idle;
    assert.ok(
      allocations.every((n) => n <= 2),
      'The declared maximum must not be reserved for one observed byte',
    );
    stop.abort();
    assert.equal(await task, 'request_cancelled');
  } finally {
    stop.abort();
    idle.release();
    await task;
  }
});

test('crossing block boundaries never changes bytes for absent, accurate, under- or overstated lengths', async (t) => {
  const bytes = Buffer.alloc(180013);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17) % 253;
  const sizes = [1, 0, 19, 511, 8199, 7, 63 * 1024, 3, 12001];
  const replies = [undefined, bytes.length, bytes.length - 701, bytes.length + 30].map(
    (h) => reused(bytes, sizes, 200, h).response,
  );
  const { client } = gateway(t, () => replies.shift()!);
  while (replies.length) {
    const out = await client.download('f', {}, bytes.length + 30);
    assert.deepEqual(out, bytes);
    assert.equal(out.buffer.byteLength, bytes.length);
  }
});

test('a decoded loopback HTTP download is complete even when the encoded Content-Length is smaller', async () => {
  const raw = Buffer.alloc(256 * 1024 + 1);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 13) % 199;
  const encoded = gzipSync(raw);
  assert.ok(encoded.length < raw.length - 1);
  const urls: string[] = [];
  const server = createServer((req, res) => {
    urls.push(req.url!);
    res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': encoded.length });
    res.end(encoded);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const client = new GatewayClient('http://127.0.0.1:' + address.port, 'fixture-only');
    assert.deepEqual(await client.download('compressed', {}, raw.length), raw);
    await assert.rejects(client.download('compressed', {}, raw.length - 1), {
      code: 'gateway_response_too_large',
    });
    assert.deepEqual(urls, ['/v1/files/compressed/content', '/v1/files/compressed/content']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
  }
});
