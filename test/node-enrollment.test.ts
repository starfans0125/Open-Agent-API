import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { sha } from '../src/core/util.js';
import { secondToken, setup, token } from './helpers.js';

type Fixture = Awaited<ReturnType<typeof setup>>;
const enroll = (s: Fixture, nodeId: string, who = token) =>
  s.request(
    'POST',
    '/v1/nodes/enroll',
    {
      node_id: nodeId,
      agents: ['*'],
      capabilities: ['*'],
    },
    who,
  );
const legacy = (s: Fixture, nodeId: string) =>
  s.request('POST', '/v1/keys', {
    name: nodeId,
    agents: ['*'],
    scopes: ['node'],
  });
const list = async (s: Fixture) => (await s.request('GET', '/v1/nodes/registrations')).json().data;
const enrolled = (s: Fixture, id: string) => s.hub.credentials.filter((c) => c.nodeId === id);

function loseEnrollment(
  t: TestContext,
  s: Fixture,
  outcome: 'commit' | 'rollback',
  immediatelyReadable = false,
) {
  const { store } = s;
  const prepare = store.prepare.bind(store);
  const insert = prepare(`INSERT INTO node_credentials(id,owner,payload)
      SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM node_policies WHERE node_id=?)`);
  const run = insert.run.bind(insert);
  let writes = 0;
  let readable = immediatelyReadable;
  const io = () =>
    Object.assign(new Error('fixture node enrollment acknowledgement unavailable'), {
      code: 'ERR_SQLITE_ERROR',
      errcode: 10,
    });
  t.mock.method(insert, 'run', (...args: [string, string, string, string]) => {
    if (++writes !== 1) return run(...args);
    if (outcome === 'rollback') store.db.exec('BEGIN IMMEDIATE');
    run(...args);
    if (outcome === 'rollback') store.db.exec('ROLLBACK');
    throw io();
  });
  t.mock.method(store, 'prepare', (sql: string) => {
    if (writes && !readable && sql === 'SELECT owner,payload FROM node_credentials WHERE id=?')
      throw io();
    return prepare(sql);
  });
  return {
    get writes() {
      return writes;
    },
    restoreReadback() {
      readable = true;
    },
  };
}

test(
  'a witnessed enrollment returns the original secret and joins using its hash',
  { timeout: 8000 },
  async (t) => {
    const s = await setup();
    const nodeId = 'witnessed-node';
    let peer: WebSocket | undefined;
    try {
      assert.equal((await legacy(s, 'local')).json().error.code, 'node_exists');
      s.store.db.exec(`CREATE TEMP TRIGGER ignore_node_enrollment BEFORE INSERT ON node_credentials
      BEGIN SELECT RAISE(IGNORE); END`);
      const refused = await enroll(s, nodeId);
      assert.equal(refused.json().error.code, 'persistence_failed');
      assert.equal(enrolled(s, nodeId).length, 0);
      s.store.db.exec('DROP TRIGGER ignore_node_enrollment');
      const lost = loseEnrollment(t, s, 'commit', true);
      const reply = await enroll(s, nodeId);
      assert.equal(reply.statusCode, 200, reply.body);
      assert.equal(lost.writes, 1);
      const raw = reply.json().token as string;
      assert.match(raw, /^oan_/);
      const stored = String(
        s.store.db.prepare('SELECT payload FROM node_credentials WHERE id=?').get(nodeId)?.payload,
      );
      assert.equal(stored.includes(raw), false);
      assert.equal(JSON.parse(stored).token, 'sha256:' + sha(raw));
      assert.equal(enrolled(s, nodeId).length, 1);

      const url = await s.listen();
      peer = new WebSocket(url.replace('http:', 'ws:') + '/v1/nodes/connect', {
        headers: { authorization: 'Bearer ' + raw, 'x-oaa-node-id': nodeId },
      });
      await once(peer, 'open');
      const message = Promise.race([
        once(peer, 'message').then(([data]) => String(data)),
        once(peer, 'close').then(() => {
          throw new Error('Node handshake closed before welcome.');
        }),
      ]);
      peer.send(
        JSON.stringify({
          type: 'hello',
          protocol: 'oaa/1',
          advertisement: {
            nodeId,
            providers: [],
            natives: [],
            capabilities: [],
            warm: [],
            concurrency: 1,
          },
        }),
      );
      assert.equal(JSON.parse(await message).type, 'welcome');
    } finally {
      peer?.terminate();
      await s.cleanup();
    }
  },
);

for (const outcome of ['commit', 'rollback'] as const) {
  test(`unreadable node enrollment reserves only its ID until readback proves ${outcome}`, async (t) => {
    const s = await setup();
    const nodeId = 'reserved-node';
    const lost = loseEnrollment(t, s, outcome);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const initial = await legacy(s, nodeId);
      assert.equal(initial.statusCode, 409, initial.body);
      assert.equal(initial.json().error.code, 'effect_outcome_unknown');
      assert.equal(initial.json().token, undefined);
      assert.equal(enrolled(s, nodeId).length, 0);
      assert.ok(!(await list(s)).some((row: { nodeId: string }) => row.nodeId === nodeId));
      assert.equal((await enroll(s, nodeId)).json().error.code, 'effect_outcome_unknown');
      assert.equal((await enroll(s, nodeId, secondToken)).json().error.code, 'node_exists');
      const independent = await legacy(s, 'independent-node');
      assert.equal(independent.statusCode, 200, independent.body);
      assert.equal(enrolled(s, 'independent-node').length, 1);
      assert.equal(lost.writes, 2);

      t.mock.timers.tick(100);
      assert.equal((await enroll(s, nodeId)).json().error.code, 'effect_outcome_unknown');
      lost.restoreReadback();
      t.mock.timers.tick(200);
      assert.equal(lost.writes, 2, 'recovery never repeats enrollment');
      if (outcome === 'commit') {
        const stored = JSON.parse(
          String(
            s.store.db.prepare('SELECT payload FROM node_credentials WHERE id=?').get(nodeId)
              ?.payload,
          ),
        );
        assert.deepEqual(enrolled(s, nodeId), [stored]);
        const registration = (await list(s)).find(
          (row: { nodeId: string }) => row.nodeId === nodeId,
        );
        assert.equal(registration.source, 'enrolled');
        assert.equal(registration.token, undefined);
        assert.ok(!JSON.stringify(registration).includes(stored.token));
        assert.equal((await enroll(s, nodeId)).json().error.code, 'node_exists');
        assert.equal(lost.writes, 2);
        assert.equal((await s.request('POST', `/v1/nodes/${nodeId}/revoke`, {})).statusCode, 200);
        assert.equal(s.hub.policy(nodeId), 'revoked');
        assert.equal((await legacy(s, nodeId)).json().error.code, 'node_exists');
      } else {
        assert.equal(enrolled(s, nodeId).length, 0);
        const replacement = await enroll(s, nodeId);
        assert.equal(replacement.statusCode, 200, replacement.body);
        assert.equal(lost.writes, 3);
        assert.equal(enrolled(s, nodeId).length, 1);
      }
    } finally {
      t.mock.timers.reset();
      await s.cleanup();
    }
  });
}
