import assert from 'node:assert/strict';
import { get, type ClientRequest, type IncomingMessage } from 'node:http';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { AbortableWait } from '../src/core/abortable-wait.js';
import { sha } from '../src/core/util.js';
import { streamSlots } from '../src/gateway/stream-slots.js';
import { openEventStream } from '../src/gateway/streams.js';
import { principal, setup } from './helpers.js';

const frame =
  'event: response.completed\ndata: ' +
  JSON.stringify('\u4e2d\u{1f600}' + '\u0001'.repeat(999_997)) +
  '\n\n';
const idleByteCap = 8 * 1024 * 1024;

async function fixture(mode: 'replay' | 'terminal' | 'idle', stallMs: number, encoded = false) {
  const s = await setup();
  const app = Fastify();
  const requests: ClientRequest[] = [];
  const key = s.auth.create(principal, 'fixture reader', ['*'], ['read']);
  const headers = { authorization: 'Bearer ' + key.token };
  const p = s.auth.authenticate(headers.authorization);
  const slots = streamSlots(s.store);
  let releases = 0;
  let frameReleases = 0;
  const started = Promise.withResolvers<{
    queued: number;
    rawQueue: number;
    closed: boolean;
    slots: number;
  }>();
  const transported = Promise.withResolvers<{
    destroyed: boolean;
    finished: boolean;
    queue: number;
  }>();
  const drained = Promise.withResolvers<boolean>();
  app.get('/fixture', async (req, reply) => {
    req.principal = s.auth.authenticate(req.headers.authorization);
    const release = slots.acquire(req.principal);
    const raw = reply.raw;
    const socket = raw.socket!;
    let finished = false;
    raw.once('finish', () => {
      finished = true;
    });
    // Keep the idle frame below its configured cap while exceeding loopback socket buffers.
    const stream = openEventStream(
      req,
      reply,
      s.auth,
      {},
      mode === 'idle' ? idleByteCap : 2 * 1024 * 1024,
      'sse',
      { stallMs },
    );
    stream.onTransportClose(() => {
      releases++;
      release();
      transported.resolve({
        destroyed: socket.destroyed,
        finished,
        queue: stream.backlog(),
      });
    });
    if (encoded)
      stream.writeEncoded(() => {
        const bytes = Buffer.from(frame);
        const split = bytes.indexOf(Buffer.from('\u4e2d')) + 1;
        return {
          parts: [bytes.subarray(0, split), bytes.subarray(split, -2), bytes.subarray(-2)],
          release: () => frameReleases++,
        };
      });
    else stream.write(frame);
    if (mode === 'terminal') stream.close();
    else if (mode === 'replay') void stream.drained(1024).then(drained.resolve);
    started.resolve({
      queued: stream.backlog(),
      rawQueue: raw.writableLength,
      closed: stream.closed,
      slots: slots.count(p).subject,
    });
  });
  const url = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/fixture';
  const pause = () =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const request = get(url, { agent: false, headers }, (response) => {
        response.on('error', () => {});
        response.pause();
        response.socket.pause();
        resolve(response);
      });
      request.on('error', reject);
      requests.push(request);
    });
  return {
    s,
    pause,
    started: started.promise,
    transported: transported.promise,
    drained: drained.promise,
    count: () => slots.count(p).subject,
    releases: () => releases,
    frameReleases: () => frameReleases,
    revoke: () => s.auth.revoke(principal, String(key.id)),
    close: async () => {
      requests.forEach((request) => request.destroy());
      await app.close();
      await s.cleanup();
    },
  };
}

const wait = <T>(value: Promise<T>) => new AbortableWait(value).wait(AbortSignal.timeout(8_000));

test('a stalled replay destroys the socket and empties the response queue before releasing its slot', async () => {
  const f = await fixture('replay', 100);
  try {
    assert.equal((await wait(f.pause())).statusCode, 200);
    const started = await wait(f.started);
    assert.ok(started.queued > 2 * 1024 * 1024);
    assert.ok(started.rawQueue <= 160 * 1024);
    assert.equal(started.slots, 1);
    assert.equal(started.closed, false);
    assert.equal(await wait(f.drained), false);
    assert.deepEqual(await wait(f.transported), { destroyed: true, finished: false, queue: 0 });
    assert.equal(f.count(), 0);
    assert.equal(f.releases(), 1);
    assert.equal(f.s.store.events.listenerCount('authorization'), 0);
  } finally {
    await f.close();
  }
});

test('a terminal frame behind a stalled socket holds its slot until the transport is aborted', async () => {
  const f = await fixture('terminal', 100);
  try {
    assert.equal((await wait(f.pause())).statusCode, 200);
    const started = await wait(f.started);
    assert.ok(started.queued > 2 * 1024 * 1024);
    assert.equal(started.closed, true);
    assert.equal(started.slots, 1);
    assert.deepEqual(await wait(f.transported), { destroyed: true, finished: false, queue: 0 });
    assert.equal(f.count(), 0);
    assert.equal(f.releases(), 1);
  } finally {
    await f.close();
  }
});

test('a stalled live stream below the byte cap is torn down even without another event', async () => {
  const f = await fixture('idle', 100);
  try {
    assert.equal((await wait(f.pause())).statusCode, 200);
    const started = await wait(f.started);
    assert.ok(started.queued > 0 && started.queued < idleByteCap);
    assert.equal(started.closed, false);
    assert.equal(started.slots, 1);
    assert.deepEqual(await wait(f.transported), { destroyed: true, finished: false, queue: 0 });
    assert.equal(f.count(), 0);
    assert.equal(f.releases(), 1);
  } finally {
    await f.close();
  }
});

test('a reader that resumes in time gets the entire large terminal frame', async () => {
  const f = await fixture('terminal', 1500, true);
  try {
    const response = await wait(f.pause());
    const started = await wait(f.started);
    assert.ok(started.queued > 0 && started.closed && started.slots === 1);
    await delay(35);
    assert.equal(f.count(), 1);
    assert.equal(f.frameReleases(), 0);
    const content = new Promise<Buffer>((resolve, reject) => {
      const parts: Buffer[] = [];
      response.on('data', (part: Buffer) => parts.push(part));
      response.on('error', reject);
      response.on('end', () => resolve(Buffer.concat(parts)));
    });
    response.socket.resume();
    response.resume();
    assert.equal(sha(await wait(content)), sha(frame));
    assert.equal((await wait(f.transported)).finished, true);
    assert.equal(f.count(), 0);
    assert.equal(f.releases(), 1);
    assert.equal(f.frameReleases(), 1);
  } finally {
    await f.close();
  }
});

test('a reader making steady progress can drain a frame for longer than the stall interval', async () => {
  const stallMs = 300;
  const f = await fixture('terminal', stallMs);
  try {
    const response = await wait(f.pause());
    assert.ok((await wait(f.started)).queued > 2 * 1024 * 1024);
    let ended = false;
    let failure: Error | undefined;
    response.once('end', () => {
      ended = true;
    });
    response.once('error', (error) => {
      failure = error;
    });
    const parts: Buffer[] = [];
    response.socket.resume();
    const begin = performance.now();
    while (!ended) {
      assert.ok(performance.now() - begin < 7000);
      assert.ifError(failure);
      const part = response.read(128 * 1024) as Buffer | null;
      if (part) parts.push(part);
      await delay(25);
    }
    assert.ok(performance.now() - begin > stallMs);
    assert.equal(sha(Buffer.concat(parts)), sha(frame));
    assert.equal((await wait(f.transported)).finished, true);
    assert.equal(f.releases(), 1);
  } finally {
    await f.close();
  }
});

test('revoking a draining terminal response discards pending transport bytes', async () => {
  const f = await fixture('terminal', 1500, true);
  try {
    assert.equal((await wait(f.pause())).statusCode, 200);
    const started = await wait(f.started);
    assert.ok(started.queued > 0 && started.closed && started.slots === 1);
    assert.equal(f.s.store.events.listenerCount('authorization'), 1);
    f.revoke();
    assert.deepEqual(await wait(f.transported), { destroyed: true, finished: false, queue: 0 });
    assert.equal(f.count(), 0);
    assert.equal(f.releases(), 1);
    assert.equal(f.frameReleases(), 1);
    assert.equal(f.s.store.events.listenerCount('authorization'), 0);
  } finally {
    await f.close();
  }
});
