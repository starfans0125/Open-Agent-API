import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { WebSocket } from 'ws';
import { sleep } from '../src/core/util.js';
import { MAX_PENDING_NODE_HANDSHAKES, rejectNodeUpgrade } from '../src/fabric/node-connections.js';
import { NODE_HANDSHAKE_MS } from '../src/fabric/node-messages.js';
import { invocationSchema } from '../src/gateway/protocol.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, principal, setup, waitFor } from './helpers.js';

type Credential = { nodeId: string; token: string };
type Frame = { type: string; id?: string; leaseId?: string };

async function fixture() {
  const s = await setup(undefined, { localWorker: undefined });
  const clients = new Set<WebSocket>();
  const url = new URL('/v1/nodes/connect', await s.listen());
  const headers = ({ nodeId, token }: Credential) => ({
    Authorization: `Bearer ${token}`,
    'X-OAA-Node-ID': nodeId,
  });
  const dial = async (credential: Credential) => {
    const peer = new WebSocket(url.href.replace(/^http/, 'ws'), {
      headers: headers(credential),
      handshakeTimeout: 2000,
    });
    clients.add(peer);
    const status = await new Promise<number>((resolve, reject) => {
      peer.once('open', () => resolve(101));
      peer.once('unexpected-response', (_request, response) => {
        resolve(response.statusCode!);
        response.destroy();
        peer.terminate();
      });
      peer.on('error', reject);
      peer.once('close', () => {
        clients.delete(peer);
        reject(Error('Connection closed before upgrade'));
      });
    });
    return { status, peer };
  };
  return {
    ...s,
    enroll: (nodeId: string) => ({
      nodeId,
      token: s.auth.enroll(principal, nodeId, ['*'], ['*']).token,
    }),
    dial,
    open: async (credential: Credential) => {
      const { status, peer } = await dial(credential);
      assert.equal(status, 101);
      return peer;
    },
    reopen: async (credential: Credential) => {
      let opened: WebSocket | undefined;
      await waitFor(async () => {
        const { status, peer } = await dial(credential);
        if (status === 503) return false;
        assert.equal(status, 101);
        opened = peer;
        return true;
      }, 1000);
      return opened!;
    },
    badUpgrade: (credential: Credential) =>
      new Promise<number>((resolve, reject) => {
        const request = get(
          url,
          { headers: { ...headers(credential), Connection: 'Upgrade', Upgrade: 'websocket' } },
          (response) => {
            response.resume();
            resolve(response.statusCode!);
          },
        );
        request.on('error', reject);
        request.setTimeout(2000, () => request.destroy(Error('Upgrade response timed out')));
      }),
    cleanup: async () => {
      for (const peer of clients) peer.terminate();
      await s.cleanup();
    },
  };
}

function send(peer: WebSocket, message: unknown) {
  peer.send(JSON.stringify(message));
}

function hello(peer: WebSocket, { nodeId }: Credential) {
  send(peer, {
    type: 'hello',
    protocol: 'oaa/1',
    advertisement: {
      nodeId,
      providers: ['fixture'],
      natives: [],
      capabilities: [],
      warm: [],
      concurrency: 1,
    },
  });
}

async function exchange(peer: WebSocket, expected: string, sent: () => void) {
  const incoming = once(peer, 'message');
  sent();
  const [bytes] = await incoming;
  assert.equal((JSON.parse(bytes.toString()) as Frame).type, expected);
}

test('a failed upgrade reply releases the raw socket even when its write errors', async () => {
  const transport = new Duplex({
    autoDestroy: false,
    read() {},
    write(_bytes, _encoding, callback) {
      callback(Error('Fixture transport disappeared'));
    },
  });
  const closed = new Promise<void>((resolve) => transport.once('close', resolve));
  rejectNodeUpgrade(transport, 503);
  await closed;
  assert.equal(transport.destroyed, true);
});

test('a pending hello holds only its own identity and releases its slot on disconnect or bad hello', async () => {
  const s = await fixture();
  try {
    const pending = s.enroll('pending');
    const healthy = s.enroll('healthy');
    assert.equal(await s.badUpgrade(pending), 400);
    const waiting = await s.open(pending);
    assert.equal((await s.dial(pending)).status, 503);
    assert.equal((await s.dial({ ...pending, token: 'incorrect' })).status, 401);
    assert.equal(s.hub.nodes.has(pending.nodeId), false);
    const live = await s.open(healthy);
    await exchange(live, 'welcome', () => hello(live, healthy));

    const disconnected = once(waiting, 'close');
    waiting.terminate();
    await disconnected;
    const malformed = await s.reopen(pending);
    const refused = once(malformed, 'close');
    send(malformed, { type: 'heartbeat' });
    assert.equal((await refused)[0], 1008);

    const retry = await s.reopen(pending);
    await exchange(retry, 'welcome', () => hello(retry, pending));
    await exchange(live, 'heartbeat_ack', () => send(live, { type: 'heartbeat' }));
    assert.equal(s.hub.nodes.size, 2);
  } finally {
    await s.cleanup();
  }
});

test('gateway-wide saturation does not count registered workers and frees capacity on welcome or revocation', async () => {
  const s = await fixture();
  try {
    const healthy = s.enroll('online');
    const live = await s.open(healthy);
    await exchange(live, 'welcome', () => hello(live, healthy));
    const burst = Array.from({ length: MAX_PENDING_NODE_HANDSHAKES }, (_, i) =>
      s.enroll(`pending-${i}`),
    );
    const extra = s.enroll('next');
    const spare = s.enroll('spare');
    const pending = await Promise.all(burst.map((credential) => s.open(credential)));
    assert.equal((await s.dial(extra)).status, 503);
    assert.equal(s.hub.nodes.size, 1);
    await exchange(live, 'heartbeat_ack', () => send(live, { type: 'heartbeat' }));

    await exchange(pending[0]!, 'welcome', () => hello(pending[0]!, burst[0]!));
    await s.open(extra);
    assert.equal((await s.dial(spare)).status, 503);

    const revoked = once(pending[1]!, 'close');
    const reply = await s.request('POST', `/v1/nodes/${burst[1]!.nodeId}/revoke`, {});
    assert.equal(reply.statusCode, 200, reply.body);
    await revoked;
    assert.equal((await s.dial(burst[1]!)).status, 401);
    const recovered = await s.reopen(spare);
    await exchange(recovered, 'welcome', () => hello(recovered, spare));
    assert.equal(s.hub.nodes.size, 3);
  } finally {
    await s.cleanup();
  }
});

test('the hello deadline releases silent peers even when they cannot answer a close frame', async () => {
  const s = await fixture();
  try {
    const silent = s.enroll('silent');
    const rejected = s.enroll('rejected');
    const first = await s.open(silent);
    const second = await s.open(rejected);
    const ended = Promise.all([once(first, 'close'), once(second, 'close')]);
    first.pause();
    second.pause();
    send(second, { type: 'heartbeat' });
    assert.equal((await s.dial(rejected)).status, 503);
    await sleep(NODE_HANDSHAKE_MS + 50);
    const replacement = await s.reopen(silent);
    const replacementAfterBadHello = await s.reopen(rejected);
    first.resume();
    second.resume();
    const [[closeCode]] = await ended;
    assert.equal(closeCode, 1006);
    await exchange(replacement, 'welcome', () => hello(replacement, silent));
    await exchange(replacementAfterBadHello, 'welcome', () =>
      hello(replacementAfterBadHello, rejected),
    );
  } finally {
    await s.cleanup();
  }
});

test('shutdown does not turn a valid node reconnect into a permanent credential rejection', async () => {
  const s = await fixture();
  try {
    const pending = s.enroll('pending-at-shutdown');
    const revoked = s.enroll('already-revoked');
    assert.equal(
      (await s.request('POST', `/v1/nodes/${revoked.nodeId}/revoke`, {})).statusCode,
      200,
    );
    const peer = await s.open(pending);
    const ended = once(peer, 'close');
    await s.hub.close(); // The HTTP listener may still be open in Fastify preClose.
    await ended;
    assert.equal((await s.dial(pending)).status, 503);
    assert.equal((await s.dial(revoked)).status, 401);
    assert.equal((await s.dial({ ...pending, token: 'incorrect' })).status, 401);
  } finally {
    await s.cleanup();
  }
});

test('welcome precedes dispatch when registering a worker wakes an already queued run', async () => {
  const s = await fixture();
  const record = (peer: WebSocket) => {
    const frames: Frame[] = [];
    peer.on('message', (bytes) => frames.push(JSON.parse(bytes.toString()) as Frame));
    return frames;
  };
  const respond = (peer: WebSocket, { id, leaseId }: Frame, result: unknown) =>
    send(peer, { type: 'result', id, leaseId, result });
  const finish = async (peer: WebSocket, frames: Frame[]) => {
    const install = frames.find((frame) => frame.type === 'install')!;
    respond(peer, install, { installed: true });
    await waitFor(() => frames.some((frame) => frame.type === 'execute'));
    respond(
      peer,
      frames.find((frame) => frame.type === 'execute')!,
      { text: 'fixture', calls: [] },
    );
  };
  try {
    s.store.publish(principal.owner, makeBundle(agent()));
    const occupied = s.enroll('occupied');
    const waiting = s.enroll('new-capacity');
    const first = await s.open(occupied);
    const firstFrames = record(first);
    await exchange(first, 'welcome', () => hello(first, occupied));
    const submit = (input: string) =>
      s.kernel.submit(principal, invocationSchema.parse({ agent: 'agent/test', input }));
    const firstRun = submit('occupy the first slot');
    await waitFor(() => firstFrames.some((frame) => frame.type === 'install'));
    const secondRun = submit('wait for new capacity');
    await waitFor(() => !!s.hub.waiting(secondRun.id, principal.owner));
    const second = await s.open(waiting);
    const secondFrames = record(second);
    hello(second, waiting);
    await waitFor(() => secondFrames.length >= 2);
    assert.deepEqual(
      secondFrames.slice(0, 2).map((frame) => frame.type),
      ['welcome', 'install'],
    );
    await Promise.all([finish(first, firstFrames), finish(second, secondFrames)]);
    for (const run of [firstRun, secondRun]) {
      const result = await s.kernel.wait(run.id, false, AbortSignal.timeout(3000));
      assert.equal(result.status, 'completed', JSON.stringify(result.error));
    }
  } finally {
    await s.cleanup();
  }
});
