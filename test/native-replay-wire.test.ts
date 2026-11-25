import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { leaseNativeReplayWire, nativeEventWire } from '../src/gateway/native-replay-wire.js';
import { makeBundle } from '../src/lang/bundle.js';
import {
  canonicalReplayPayloadOf,
  planReplayPage,
  readEventHistory,
} from '../src/store/event-history.js';
import { agent, setup, secondToken } from './helpers.js';

const text = 'x\u4e2d\u{1f600}\n"\\\u0001'.repeat(40_000);
const budget = 256 * 1024;

for (const encoding of ['UTF-8', 'UTF-16le', 'UTF-16be'])
  test(`replay planning keeps exact stored byte boundaries in ${encoding}`, () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`PRAGMA encoding='${encoding}'; CREATE TABLE events (
        id INTEGER PRIMARY KEY, run_id TEXT, payload TEXT NOT NULL
      ); CREATE INDEX event_run ON events(run_id,id);`);
      const insert = db.prepare('INSERT INTO events(run_id,payload) VALUES(?,?)');
      insert.run('one', JSON.stringify({ text: '\u4e2d\u{1f600}\\' }));
      insert.run('other', text);
      insert.run('one', 'with\0trailing-bytes');
      insert.run('one', JSON.stringify({ text }));
      insert.run('one', Buffer.from([0, 0xff, 0x80, 0]));
      assert.equal(db.prepare('PRAGMA encoding').get()?.encoding, encoding);
      const [a, b, c, d] = db
        .prepare(
          "SELECT length(CAST(payload AS BLOB)) AS bytes FROM events WHERE run_id='one' ORDER BY id",
        )
        .all()
        .map((r) => Number(r.bytes)) as [number, number, number, number];
      assert.ok(c > budget);
      assert.deepEqual(planReplayPage(db, 'one', 0, 500, a + b - 1), {
        count: 1,
        bytes: a,
        more: true,
      });
      assert.deepEqual(planReplayPage(db, 'one', 0, 500, a + b), {
        count: 2,
        bytes: a + b,
        more: true,
      });
      assert.deepEqual(planReplayPage(db, 'one', 3, 500, budget), {
        count: 1,
        bytes: c,
        more: true,
      });
      assert.deepEqual(planReplayPage(db, 'one', 4, 500, budget), {
        count: 1,
        bytes: d,
        more: false,
      });
      assert.deepEqual(planReplayPage(db, 'one', 5, 500, budget), {
        count: 0,
        bytes: 0,
        more: false,
      });
    } finally {
      db.close();
    }
  });

async function fixture() {
  const s = await setup();
  s.store.publish('owner', makeBundle(agent()));
  const response = await s.request('POST', '/v1/responses', {
    model: 'agent/test',
    input: 'fixture',
  });
  assert.equal(response.statusCode, 200);
  const run = String(response.json().id);
  const add = (data: string) => s.store.emit(run, 'tool.progress', { text: data }).id;
  const eventAt = (id: number) => {
    const event = s.store.replayHistory(run, id - 1, 1, budget, true).events[0]!;
    assert.equal(event.id, id);
    return event;
  };
  return { s, run, add, eventAt };
}

test('canonical replay can avoid decoding while keeping exactly the normal native wire', async () => {
  const { s, run, add, eventAt } = await fixture();
  try {
    const id = add(text + '\ud800\udc00\udfff');
    const plain = s.store.history(run, id - 1, 1)[0]!;
    const expected = `id: ${plain.id}\nevent: ${plain.type}\ndata: ${JSON.stringify(plain)}\n\n`;
    const replay = eventAt(id);
    assert.equal(
      s.store.db.prepare('SELECT wire_json FROM events WHERE id=?').get(id)?.wire_json,
      1,
    );
    Object.defineProperty(replay, 'data', {
      get() {
        assert.fail('Canonical replay should not rebuild the data object');
      },
    });
    assert.equal(nativeEventWire(replay), expected);
    const body = canonicalReplayPayloadOf(replay);
    assert.ok(Buffer.isBuffer(body));
    const wire = leaseNativeReplayWire(s.store, 'owner', replay);
    assert.ok(wire);
    assert.equal(wire.parts[1], body);
    assert.equal(Buffer.concat(wire.parts).toString('utf8'), expected);
    wire.release();
  } finally {
    await s.cleanup();
  }
});

test('non-UTF-8 databases keep the text replay path and exact SSE bytes', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      "PRAGMA encoding='UTF-16le'; CREATE TABLE events(id INTEGER PRIMARY KEY,run_id TEXT,type TEXT,time INTEGER,payload TEXT,wire_json INTEGER)",
    );
    const payload = JSON.stringify({ text });
    db.prepare("INSERT INTO events VALUES(1,'resp_utf16','tool.progress',7,?,1)").run(payload);
    assert.equal(db.prepare('PRAGMA encoding').get()?.encoding, 'UTF-16le');
    const [replayed] = readEventHistory(db, 'resp_utf16', 0, 1, true);
    const [plain] = readEventHistory(db, 'resp_utf16', 0, 1);
    assert.ok(replayed && plain);
    assert.equal(canonicalReplayPayloadOf(replayed), payload);
    assert.equal(
      nativeEventWire(replayed),
      'id: 1\nevent: tool.progress\ndata: ' + JSON.stringify(plain) + '\n\n',
    );
  } finally {
    db.close();
  }
});

test('invalid bytes in marked text fall back to the normal decoded SSE frame', async () => {
  const { s, run, eventAt } = await fixture();
  try {
    const payload = Buffer.concat([
      Buffer.from('{"text":"' + 'x'.repeat(128 * 1024)),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    const id = Number(
      s.store.db
        .prepare(
          "INSERT INTO events(run_id,type,time,payload,wire_json) VALUES(?,'tool.progress',7,CAST(? AS TEXT),1)",
        )
        .run(run, payload).lastInsertRowid,
    );
    const event = eventAt(id);
    assert.equal(canonicalReplayPayloadOf(event), undefined);
    const plain = s.store.history(run, id - 1, 1)[0]!;
    assert.equal(
      nativeEventWire(event),
      `id: ${id}\nevent: tool.progress\ndata: ${JSON.stringify(plain)}\n\n`,
    );
    assert.ok(String(event.data.text).endsWith('\ufffd'));
  } finally {
    await s.cleanup();
  }
});

test('unmarked legacy JSON keeps its normal SSE encoding, including escaped values', async () => {
  const { s, run, eventAt } = await fixture();
  try {
    const legacy = JSON.stringify({ text, count: 1, escaped: 'x' }, null, 2)
      .replace('"count": 1', '"count": 1.00')
      .replace('"escaped": "x"', '"escaped": "\\u0078"');
    const id = Number(
      s.store.db
        .prepare('INSERT INTO events(run_id,type,time,payload) VALUES(?,?,?,?)')
        .run(run, 'tool.progress', Date.now(), legacy).lastInsertRowid,
    );
    assert.equal(
      s.store.db.prepare('SELECT wire_json FROM events WHERE id=?').get(id)?.wire_json,
      0,
    );
    const event = s.store.history(run, id - 1, 1)[0]!;
    assert.equal(
      nativeEventWire(eventAt(id)),
      `id: ${id}\nevent: tool.progress\ndata: ${JSON.stringify(event)}\n\n`,
    );
  } finally {
    await s.cleanup();
  }
});

test('a format marker cannot turn malformed stored JSON into an SSE frame', async () => {
  const { s, run, add } = await fixture();
  try {
    const id = add(text);
    s.store.db
      .prepare('UPDATE events SET payload=? WHERE id=?')
      .run('invalid private fixture ' + text, id);
    s.store.db.prepare('UPDATE events SET wire_json=1 WHERE id=?').run(id);
    const response = await s.request('GET', `/v1/runs/${run}/events?after=${id - 1}`);
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /event: error/);
    assert.match(response.body, /persistence_failed/);
    assert.doesNotMatch(response.body, /invalid private fixture|event: tool\.progress/);
  } finally {
    await s.cleanup();
  }
});

test('native replay shares an exact active frame and drops it after the last lease', async () => {
  const { s, add, eventAt } = await fixture();
  try {
    const id = add(text);
    const event = eventAt(id);
    const first = leaseNativeReplayWire(s.store, 'owner', event);
    assert.ok(first);
    assert.equal(Buffer.concat(first.parts).toString('utf8'), nativeEventWire(event));
    const another = eventAt(id);
    Object.defineProperty(another, 'data', {
      get() {
        assert.fail('An exact stored payload should not be decoded again on a cache hit');
      },
    });
    const second = leaseNativeReplayWire(s.store, 'owner', another);
    assert.equal(second?.parts, first.parts);
    assert.equal(leaseNativeReplayWire(s.store, 'second', another), undefined);
    first.release();
    first.release();
    const third = leaseNativeReplayWire(s.store, 'owner', another);
    assert.equal(third?.parts, first.parts);
    second?.release();
    third?.release();

    const fresh = leaseNativeReplayWire(s.store, 'owner', eventAt(id));
    assert.ok(fresh);
    assert.notEqual(fresh.parts, first.parts);
    assert.deepEqual(fresh.parts, first.parts);
    fresh.release();
  } finally {
    await s.cleanup();
  }
});

test('a changed stored payload with the same event ID cannot reuse the earlier frame', async () => {
  const { s, run, add, eventAt } = await fixture();
  try {
    const id = add(text);
    const original = leaseNativeReplayWire(s.store, 'owner', eventAt(id));
    assert.ok(original);
    try {
      const changed = 'y' + text.slice(1);
      s.store.db
        .prepare('UPDATE events SET payload=? WHERE run_id=? AND id=?')
        .run(JSON.stringify({ text: changed }, null, 2), run, id);
      assert.equal(
        s.store.db.prepare('SELECT wire_json FROM events WHERE id=?').get(id)?.wire_json,
        0,
      );
      const current = eventAt(id);
      assert.equal(leaseNativeReplayWire(s.store, 'owner', current), undefined);
      const previous = Buffer.concat(original.parts);
      assert.equal(Buffer.byteLength(nativeEventWire(current)), previous.length);
      const path = '/v1/runs/' + run + '/events?after=' + String(id - 1);
      const reply = await s.request('GET', path);
      assert.equal(reply.statusCode, 200);
      assert.equal(reply.body, nativeEventWire(current));
      assert.notEqual(reply.body, previous.toString('utf8'));
      assert.equal((await s.request('GET', path, undefined, secondToken)).statusCode, 404);
    } finally {
      original.release();
    }
  } finally {
    await s.cleanup();
  }
});

test('the active cache refuses extra entries without evicting a pending frame', async () => {
  const { s, add, eventAt } = await fixture();
  try {
    const ids = Array.from({ length: 5 }, (_, index) => add(String(index) + text));
    const leases = ids
      .slice(0, 4)
      .map((id) => leaseNativeReplayWire(s.store, 'owner', eventAt(id)));
    assert.ok(leases.every(Boolean));
    assert.equal(leaseNativeReplayWire(s.store, 'owner', eventAt(ids[4]!)), undefined);
    const same = leaseNativeReplayWire(s.store, 'owner', eventAt(ids[0]!));
    assert.equal(same?.parts, leases[0]!.parts);
    same?.release();
    leases[0]!.release();
    const next = leaseNativeReplayWire(s.store, 'owner', eventAt(ids[4]!));
    assert.ok(next);
    next.release();
    for (const lease of leases) lease?.release();
  } finally {
    await s.cleanup();
  }
});

test('large unique frames fall back without overrunning the active cache byte budget', async () => {
  const { s, add, eventAt } = await fixture();
  try {
    const escaped = '\u0001'.repeat(750_000);
    const first = leaseNativeReplayWire(s.store, 'owner', eventAt(add(escaped)));
    assert.ok(first);
    const id = add('other' + escaped);
    const second = leaseNativeReplayWire(s.store, 'owner', eventAt(id));
    const other = leaseNativeReplayWire(s.store, 'owner', eventAt(id));
    assert.ok(second && other);
    assert.notEqual(second.parts, other.parts, 'only one large entry fits the byte budget');
    second.release();
    other.release();
    first.release();
    const next = leaseNativeReplayWire(s.store, 'owner', eventAt(id));
    const shared = leaseNativeReplayWire(s.store, 'owner', eventAt(id));
    assert.ok(next && shared);
    assert.equal(next.parts, shared.parts);
    next.release();
    shared.release();
  } finally {
    await s.cleanup();
  }
});
