import test from 'node:test';
import assert from 'node:assert/strict';
import { readSseStream, readResponseText } from '../src/providers/http-stream.js';
import { Fault } from '../src/core/util.js';
import { probeA2A, runA2A } from '../src/engines/a2a.js';
import type { FetchLike } from '../src/engines/a2a.js';
import { workerSchema } from '../src/config/config.js';
import { agent } from './helpers.js';

const signal = () => new AbortController().signal;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}
// An array specifies byte offsets at which the transport splits the same wire body.
function response(text: string | Uint8Array, size: number | readonly number[] = 1, close = true) {
  const bytes = typeof text === 'string' ? Buffer.from(text) : text;
  let offset = 0,
    part = 0,
    cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset < bytes.length) {
        const end = typeof size === 'number' ? offset + size : (size[part++] ?? bytes.length);
        controller.enqueue(bytes.subarray(offset, end));
        offset = end;
      } else if (close) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    cancelled: () => cancelled,
    body,
  };
}

for (const newline of ['\n', '\r\n', '\r'])
  test(`SSE handles ${JSON.stringify(newline)} at every byte boundary without changing payload spaces`, async () => {
    const text =
      '\ufeff' +
      [
        'event: result',
        ': comment',
        'data:  保留 空格',
        'data:\tsecond',
        '',
        'data',
        '',
        'data: unfinished',
      ].join(newline);
    const source = response(text);
    const events = await collect(readSseStream(source.response, signal()));
    assert.deepEqual(
      events.map(({ event, data }) => ({ event, data })),
      [
        { event: 'result', data: ' 保留 空格\n\tsecond' },
        { event: 'message', data: '' },
      ],
    );
    assert.equal(source.body.locked, false);
  });

test('the optional SSE byte count comes from decoded data, not a field on the wire', async () => {
  const wire = 'dataBytes: 1\r\ndata: \u6c34\r\ndata: \u{1f680}\r\n\r\n';
  const [plain] = await collect(readSseStream(response(wire).response, signal()));
  const [measured] = await collect(
    readSseStream(response(wire).response, signal(), { includeDataBytes: true }),
  );
  assert.equal(Object.hasOwn(plain!, 'dataBytes'), false);
  assert.deepEqual(measured, { ...plain, dataBytes: Buffer.byteLength('\u6c34\n\u{1f680}') });
});

const rejectedLimit = (code: string) => (e: unknown) =>
  e instanceof Fault && e.code === code && e.status === 502;
test('the default 2 MiB SSE data boundary does not move when the delimiter arrives separately', async () => {
  const limit = 2 * 1024 * 1024;
  for (const extra of [0, 1]) {
    const line = 'data: ' + 'a'.repeat(limit + extra),
      wire = line + '\r\n\r\n';
    for (const cuts of [[], [line.length], [line.length + 2]]) {
      const input = response(wire, cuts);
      const result = collect(readSseStream(input.response, signal(), { includeDataBytes: true }));
      if (extra) await assert.rejects(result, rejectedLimit('upstream_output_limit'));
      else {
        const [event] = await result;
        assert.equal(event?.data.length, limit);
        assert.equal(event.dataBytes, limit);
      }
      assert.equal(input.body.locked, false);
    }
  }
});

test('SSE counts UTF-8 field values and only the LF between data fields, at every split', async () => {
  const data = ' 界🙂\n\n\tend\n',
    bytes = Buffer.byteLength(data);
  for (const nl of ['\n', '\r', '\r\n']) {
    const wire = Buffer.from(
      '\ufeff' +
        [
          'data:  界🙂',
          ': ping',
          'data',
          'retry: 10',
          'data:\tend',
          'data:',
          'event: done',
          'id: old',
          'id: bad\0id',
          '',
          'data',
          '',
          '',
        ].join(nl),
    );
    for (const cuts of [1, [], ...Array.from({ length: wire.length - 1 }, (_, i) => [i + 1])]) {
      assert.deepEqual(
        await collect(
          readSseStream(response(wire, cuts).response, signal(), {
            maxEventBytes: bytes,
            includeDataBytes: true,
          }),
        ),
        [
          { id: 'old', event: 'done', data, dataBytes: bytes },
          { event: 'message', data: '', dataBytes: 0 },
        ],
      );
      await assert.rejects(
        collect(
          readSseStream(response(wire, cuts).response, signal(), {
            maxEventBytes: bytes - 1,
            limitCode: 'adapter_output_limit',
          }),
        ),
        rejectedLimit('adapter_output_limit'),
      );
    }
  }
});

test('SSE admits one empty data field at zero bytes, not the LF separating two empty fields', async () => {
  for (const cuts of [1, []]) {
    const read = (s: string, maxEventBytes: number) =>
      collect(readSseStream(response(s, cuts).response, signal(), { maxEventBytes }));
    assert.deepEqual(await read('data: \r\r', 0), [{ event: 'message', data: '' }]);
    assert.deepEqual(await read('data\ndata:\n\n', 1), [{ event: 'message', data: '\n' }]);
    await assert.rejects(read('data\ndata:\n\n', 0), rejectedLimit('upstream_output_limit'));
  }
});

test('metadata has its own bound and does not steal space from a full data value', async () => {
  const n = 16,
    data = 'x'.repeat(n),
    id = 'i'.repeat(n),
    event = 'e'.repeat(n);
  const wire = [
    'data:' + data,
    'datax: none',
    ': keep',
    'event: ' + event,
    'id:' + id,
    '',
    '',
  ].join('\n');
  for (const cuts of [1, []]) {
    assert.deepEqual(
      await collect(readSseStream(response(wire, cuts).response, signal(), { maxEventBytes: n })),
      [{ id, event, data }],
    );
    for (const line of [
      'id:' + id + 'x',
      'event: ' + event + 'x',
      ': ' + 'c'.repeat(n + 1),
      'z'.repeat(n + 1),
    ]) {
      await assert.rejects(
        collect(
          readSseStream(response(line + '\ndata:x\n\n', cuts).response, signal(), {
            maxEventBytes: n,
          }),
        ),
        rejectedLimit('upstream_output_limit'),
      );
    }
  }
});

test('SSE meters the decoded replacement bytes and strips exactly one leading BOM', async () => {
  const wire = Buffer.concat([
    Buffer.from('\ufeff\ufeffdata:x\ndata: '),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('\n\n'),
  ]);
  for (const cuts of [1, [], [wire.length - 2]]) {
    const opts = { maxEventBytes: 4, includeDataBytes: true };
    // A second BOM is part of the field name, not another stream preamble.
    assert.deepEqual(
      await collect(
        readSseStream(response(wire, cuts).response, signal(), { ...opts, maxEventBytes: 32 }),
      ),
      [{ event: 'message', data: '\ufffd(', dataBytes: 4 }],
    );
    const malformed = Buffer.concat([
      Buffer.from('data:'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('\n\n'),
    ]);
    assert.deepEqual(
      await collect(readSseStream(response(malformed, cuts).response, signal(), opts)),
      [{ event: 'message', data: '\ufffd(', dataBytes: 4 }],
    );
    await assert.rejects(
      collect(readSseStream(response(malformed, cuts).response, signal(), { maxEventBytes: 3 })),
      rejectedLimit('upstream_output_limit'),
    );
  }
});

test('a known oversized unfinished UTF-8 field stops reading without waiting for a delimiter', async () => {
  const source = response('data: ' + '界'.repeat(6), 1, false),
    stop = new AbortController();
  let observed: unknown;
  const task = collect(readSseStream(source.response, stop.signal, { maxEventBytes: 16 })).catch(
    (e) => {
      observed = e;
    },
  );
  try {
    await tick();
    assert.ok(rejectedLimit('upstream_output_limit')(observed));
    assert.equal(source.cancelled(), true);
  } finally {
    stop.abort();
    await task;
  }
  assert.equal(source.body.locked, false);
});

test('a complete SSE prefix is delivered before a later event or wire limit regardless of coalescing', async () => {
  const first = 'data: ready\n\n',
    wire = first + 'data: ' + 'x'.repeat(64) + '\n\n';
  for (const cuts of [1, [], [first.length]]) {
    for (const opts of [{ maxEventBytes: 8 }, { maxBytes: first.length }]) {
      for (const early of [true, false]) {
        const source = response(wire, cuts, false);
        const reader = readSseStream(source.response, signal(), {
          ...opts,
          limitCode: 'adapter_output_limit',
        });
        try {
          assert.deepEqual((await reader.next()).value, { event: 'message', data: 'ready' });
          if (!early) await assert.rejects(reader.next(), rejectedLimit('adapter_output_limit'));
        } finally {
          await reader.return(undefined);
        }
        assert.equal(source.cancelled(), true);
        assert.equal(source.body.locked, false);
      }
    }
    await assert.rejects(
      collect(
        readSseStream(response(first, cuts).response, signal(), { maxBytes: first.length - 1 }),
      ),
      rejectedLimit('upstream_output_limit'),
    );
  }
});

test('EOF never dispatches an unfinished terminal frame, even with a final newline', async () => {
  for (const tail of ['data: {"completed":true}', 'data: {"completed":true}\n']) {
    assert.deepEqual(await collect(readSseStream(response(tail, 100).response, signal())), []);
  }
});

test('SSE bounds unfinished lines, multi-line events, single-chunk events and total wire bytes', async () => {
  for (const wire of [
    'data: ' + 'x'.repeat(80),
    'data: ' + 'x'.repeat(40) + '\ndata: ' + 'x'.repeat(40),
    'data: ' + 'x'.repeat(80) + '\n\n',
    'data: ' + '界'.repeat(30) + '\n\n',
  ]) {
    for (const chunkSize of [1, 1024]) {
      const source = response(wire, chunkSize, false);
      await assert.rejects(
        collect(readSseStream(source.response, signal(), { maxEventBytes: 64 })),
        (error) => error instanceof Fault && error.code === 'upstream_output_limit',
      );
      assert.equal(source.cancelled(), true);
      assert.equal(source.body.locked, false);
    }
  }
  const source = response('data: x\n\n'.repeat(10), 10, false);
  await assert.rejects(
    collect(
      readSseStream(source.response, signal(), { maxBytes: 50, limitCode: 'adapter_output_limit' }),
    ),
    (error) => error instanceof Fault && error.code === 'adapter_output_limit',
  );
  assert.equal(source.cancelled(), true);
});

test('reader cancellation interrupts a stalled read and releases the stream lock', async () => {
  const controller = new AbortController();
  const source = response('', 1, false);
  const task = collect(readSseStream(source.response, controller.signal));
  const rejected = assert.rejects(
    task,
    (error) => error instanceof Fault && error.code === 'cancelled',
  );
  await tick();
  controller.abort();
  await rejected;
  assert.equal(source.cancelled(), true);
  assert.equal(source.body.locked, false);
});

test('consumer early return cancels the response instead of retaining its connection', async () => {
  const source = response('data: ready\n\n', 2, false);
  for await (const event of readSseStream(source.response, signal())) {
    assert.equal(event.data, 'ready');
    break;
  }
  assert.equal(source.cancelled(), true);
  assert.equal(source.body.locked, false);
});

test('cancellation after a complete event wins over unread overflow in the same read', async () => {
  const stop = new AbortController(),
    wire = 'data: ok\n\n' + 'data: ' + 'x'.repeat(60) + '\n\n';
  const source = response(wire, [], false);
  const reader = readSseStream(source.response, stop.signal, { maxBytes: 10, maxEventBytes: 8 });
  try {
    assert.equal((await reader.next()).value?.data, 'ok');
    stop.abort();
    await assert.rejects(reader.next(), { code: 'cancelled' });
  } finally {
    await reader.return(undefined);
  }
  assert.equal(source.cancelled(), true);
  assert.equal(source.body.locked, false);
});

test('a bare-CR terminal event dispatches without waiting for EOF or another chunk', async () => {
  const source = response('data: ready\r\r', 100, false);
  const stream = readSseStream(source.response, signal());
  const guard = setTimeout(() => {}, 500);
  try {
    assert.equal((await stream.next()).value?.data, 'ready');
  } finally {
    clearTimeout(guard);
    await stream.return(undefined);
  }
  assert.equal(source.cancelled(), true);
});

test('non-streaming response limits count UTF-8 bytes before collecting the complete body', async () => {
  for (const size of [1, 1024]) {
    const source = response('界'.repeat(30), size, false);
    await assert.rejects(
      readResponseText(source.response, signal(), {
        maxBytes: 64,
        limitCode: 'adapter_output_limit',
      }),
      rejectedLimit('adapter_output_limit'),
    );
    assert.equal(source.cancelled(), true);
    assert.equal(source.body.locked, false);
  }
  assert.equal(await readResponseText(response('保留 utf8', 1).response, signal()), '保留 utf8');
});

const a2aConfig = workerSchema.parse({
  nodeId: 'fixture',
  dataDir: '/tmp/unused-oaa-stream-test',
  adapters: { peer: { transport: 'a2a', enabled: true, url: 'https://fixture.invalid/rpc' } },
});
const a2aAgent = agent({ engine: 'adapter/peer', instructions: '' });
function a2aWireSource(complete = true) {
  let source: ReturnType<typeof response> | undefined;
  const fetch: FetchLike = async (_url, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    if (method === 'GetTask') return new Response(null, { status: 404 });
    const wire = [
      { artifactUpdate: { taskId: 't', artifact: { parts: [{ text: 'answer' }] } } },
      { statusUpdate: { taskId: 't', status: { state: 'TASK_STATE_COMPLETED' } } },
    ]
      .map((result) => `data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`)
      .join('');
    source = complete ? response(wire, 4096, false) : response(wire.trimEnd(), 10);
    return source.response;
  };
  return { fetch, cancelled: () => source?.cancelled() ?? false };
}

test('A2A waits for output persistence before returning completion', async () => {
  const gate = Promise.withResolvers<void>();
  const source = a2aWireSource();
  let settled = false;
  const task = runA2A(
    a2aAgent,
    a2aConfig,
    'fixture',
    signal(),
    async () => {
      await gate.promise;
    },
    undefined,
    source.fetch,
  ).finally(() => {
    settled = true;
  });
  try {
    await tick();
    assert.equal(settled, false);
  } finally {
    gate.resolve();
  }
  assert.equal((await task).text, 'answer');
  assert.equal(source.cancelled(), true);
});

test('A2A accepts an exact-limit terminal event on an open stream, but an extra byte cannot confirm the task', async () => {
  const limit = 2 * 1024 * 1024;
  for (const extra of [0, 1]) {
    let requests = 0,
      closed: () => boolean = () => false;
    const fetch: FetchLike = async (url, init) => {
      assert.equal(new URL(String(url)).hostname, 'fixture.invalid');
      const { id, method } = JSON.parse(String(init?.body));
      assert.match(method, /^(?:SendStreamingMessage|message\/stream)$/);
      requests++;
      const send = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result });
      const artifact = send({
        artifactUpdate: { taskId: 't', artifact: { parts: [{ text: 'answer' }] } },
      });
      const done = send({
        statusUpdate: { taskId: 't', status: { state: 'TASK_STATE_COMPLETED' } },
      }).padEnd(limit + extra, ' ');
      const wire = 'data: ' + artifact + '\n\ndata: ' + done;
      const source = response(wire + '\r\r', [Buffer.byteLength(wire)], false);
      closed = source.cancelled;
      return source.response;
    };
    const task = runA2A(a2aAgent, a2aConfig, 'fixture', signal(), async () => {}, undefined, fetch);
    if (extra)
      await assert.rejects(
        task,
        (e: unknown) => e instanceof Fault && e.code === 'adapter_output_limit' && e.uncertain,
      );
    else assert.equal((await task).text, 'answer');
    assert.equal(requests, 1);
    assert.equal(closed(), true);
  }
});

test('A2A never swallows output persistence failures or trusts an unterminated final frame', async () => {
  const source = a2aWireSource();
  const failure = new Fault('persistence_failed', 'Fixture store failure', 500);
  await assert.rejects(
    runA2A(
      a2aAgent,
      a2aConfig,
      'fixture',
      signal(),
      async () => {
        throw failure;
      },
      undefined,
      source.fetch,
    ),
    (error) => error === failure && failure.uncertain,
  );
  assert.equal(source.cancelled(), true);
  await assert.rejects(
    runA2A(
      a2aAgent,
      a2aConfig,
      'fixture',
      signal(),
      async () => {},
      undefined,
      a2aWireSource(false).fetch,
    ),
    (error) => error instanceof Fault && error.code === 'native_incomplete',
  );
});

test('A2A handshake rejects malformed cards and bounds UTF-8 bytes before decoding JSON', async () => {
  const adapter = a2aConfig.adapters.peer!;
  assert.equal(adapter.transport, 'a2a');
  if (adapter.transport !== 'a2a') throw new Error('fixture');
  for (const body of ['not-json', '{}', '{"name":""}']) {
    await assert.rejects(
      probeA2A(adapter, (async () => new Response(body)) as typeof fetch),
      (error) => error instanceof Fault && error.code === 'invalid_protocol',
    );
  }
  const large = response('界'.repeat(3 * 1024 * 1024), 65536, false);
  await assert.rejects(
    probeA2A(adapter, (async () => large.response) as typeof fetch),
    (error) => error instanceof Fault && error.code === 'adapter_output_limit',
  );
  assert.equal(large.cancelled(), true);
});

test('自研 SSE 解析器遵循事件流规则：注释、多行 data、冒号后只去一个空格、无 data 不派发', async () => {
  const text = [
    ': keep-alive comment',
    'event: first',
    'data: line one',
    'data:line two',
    'data:  two leading spaces',
    'id: 7',
    'retry: 3000',
    'unknown: ignored',
    '',
    'event: no-data-is-not-dispatched',
    '',
    'data',
    '',
    'data: default event name',
    'id: bad\u0000id',
    '',
    'data: unfinished frame at EOF',
  ].join('\n');
  for (const size of [1, 3, 7, 1000]) {
    const events = await collect(readSseStream(response(text, size).response, signal()));
    assert.deepEqual(
      events,
      [
        { id: '7', event: 'first', data: 'line one\nline two\n two leading spaces' },
        { event: 'message', data: '' },
        { event: 'message', data: 'default event name' },
      ],
      `chunk size ${size}`,
    );
  }
  // CR 与 CRLF 行结束符等价于 LF，即使 CRLF 被拆在两个分片里。
  const crlf = 'data: a\r\n\r\ndata: b\r\rdata: c\n\n';
  for (const size of [1, 2, 5, 100])
    assert.deepEqual(
      (await collect(readSseStream(response(crlf, size).response, signal()))).map((e) => e.data),
      ['a', 'b', 'c'],
      `chunk size ${size}`,
    );
});
