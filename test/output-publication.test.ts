import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { RunEvent } from '../src/core/contracts.js';
import { sha } from '../src/core/util.js';
import { makeBundle } from '../src/lang/bundle.js';
import { RunTextSink } from '../src/kernel/text-sink.js';
import { FixtureModel, setup, agent, token, waitFor, principal } from './helpers.js';
import { invocationSchema } from '../src/gateway/protocol.js';

for (const mode of ['commit', 'rollback', 'unreadable', 'delayed-rollback', 'cancel'] as const)
  test('normalized output seal with a lost acknowledgement: ' + mode, async (t) => {
    const s = await setup(new FixtureModel(() => ({ text: 'Result: {"v": 1}' })));
    t.after(() => s.cleanup());
    s.store.publish('owner', makeBundle(agent()));
    const db = s.store.db,
      exec = db.exec.bind(db),
      prepare = s.store.prepare.bind(s.store);
    let armed = false,
      lost = false,
      readable = mode === 'commit' || mode === 'rollback';
    db.function('watch_seal', () => {
      if (!lost) armed = true;
      return 1;
    });
    db.exec(
      "CREATE TEMP TRIGGER watch_seal AFTER INSERT ON events WHEN NEW.type='response.output_item.done' BEGIN SELECT watch_seal(); END",
    );
    t.mock.method(db, 'exec', (sql: string) => {
      if (sql === 'COMMIT' && armed) {
        armed = false;
        lost = true;
        exec(mode === 'rollback' || mode === 'delayed-rollback' ? 'ROLLBACK' : sql);
        throw storageError();
      }
      return exec(sql);
    });
    t.mock.method(s.store, 'prepare', (sql: string) => {
      if (lost && !readable && sql.includes(' AS output_snapshot_confirmed')) throw storageError();
      return prepare(sql);
    });
    const response = await s.request('POST', '/v1/chat/completions', {
      model: 'agent/test',
      messages: [{ role: 'user', content: 'normalized output' }],
      response_format: { type: 'json_object' },
    });
    assert.ok(lost);
    const id = s.store.allRuns()[0]!.id;
    if (!readable) {
      assert.equal(response.statusCode, 409);
      assert.equal(
        (await s.request('GET', '/v1/runs/' + id)).json().output_checkpoint_confirmed,
        false,
      );
      for (const suffix of ['/output', '/output.txt']) {
        const page = await s.request('GET', '/v1/runs/' + id + suffix);
        assert.equal(page.statusCode, 409, suffix);
        assert.equal(page.json().error.code, 'effect_outcome_unknown', suffix);
        assert.equal(page.json().error.run_id, id, suffix);
        assert.equal(page.headers['content-disposition'], undefined, suffix);
      }
      if (mode === 'cancel')
        assert.equal((await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode, 409);
      readable = true;
    } else assert.equal(response.statusCode, 200);
    const expected = mode === 'cancel' ? 'cancelled' : 'completed';
    await waitFor(() => s.store.run(id).status === expected);
    const output = await s.request('GET', '/v1/runs/' + id + '/output');
    assert.equal(output.statusCode, 200, output.body);
    assert.equal(output.json().text, '{"v":1}');
    const saved = s.store.run(id);
    assert.equal(saved.output[0]?.text, '{"v":1}');
    assert.equal(saved.usage?.total_tokens, 15);
    assert.equal(s.driver.calls, 1);
    assert.equal(
      s.store.history(saved.id).filter((e) => e.type === 'response.output_item.done').length,
      1,
    );
  });

test('large seal readback withholds the whole batch when one same-size event changed', async (t) => {
  const text = 'x\u4e2d\u{1f600}\n"\\\u0001'.repeat(60_000);
  const driver = new FixtureModel();
  driver.call = async (_agent, _messages, _signal, emit) => {
    driver.calls++;
    emit(text);
    return {
      text,
      calls: [],
      finish: 'stop',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    };
  };
  const s = await setup(driver);
  t.after(() => s.cleanup());
  s.store.publish('owner', makeBundle(agent()));
  const db = s.store.db;
  const exec = db.exec.bind(db);
  const append = s.store.recordOutput.bind(s.store);
  let id = '';
  let armed = false;
  let damaged: { id: number; payload: string } | undefined;
  const observed: RunEvent[] = [];
  t.mock.method(s.store, 'recordOutput', (...args: Parameters<typeof append>) => {
    if (!id) {
      id = args[0].id;
      s.store.events.on(id, (event) => observed.push(event));
    }
    return append(...args);
  });
  db.function('arm_large_seal', () => {
    if (!damaged) armed = true;
    return 1;
  });
  db.exec(`CREATE TEMP TRIGGER arm_large_seal AFTER INSERT ON events
    WHEN NEW.type='response.output_item.done' BEGIN SELECT arm_large_seal(); END`);
  t.mock.method(db, 'exec', (sql: string) => {
    exec(sql);
    if (!armed || sql !== 'COMMIT') return;
    armed = false;
    const row = db
      .prepare("SELECT id,payload FROM events WHERE run_id=? AND type='response.output_text.done'")
      .get(id)!;
    damaged = { id: Number(row.id), payload: String(row.payload) };
    db.prepare(
      "UPDATE events SET payload=json_set(payload,'$.text','y' || substr(json_extract(payload,'$.text'),2)) WHERE id=?",
    ).run(damaged.id);
    throw storageError();
  });
  try {
    const response = await s.request('POST', '/v1/responses', {
      model: 'agent/test',
      input: 'large seal fixture',
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.run_id, id);
    assert.equal(s.store.terminalPublications.issue(id)?.boundary, 'model');
    assert.ok(damaged);
    const changed = db.prepare('SELECT payload FROM events WHERE id=?').get(damaged.id)!;
    assert.notEqual(changed.payload, damaged.payload);
    assert.equal(Buffer.byteLength(String(changed.payload)), Buffer.byteLength(damaged.payload));
    assert.ok(!observed.some((event) => event.type.endsWith('.done')));
    db.prepare('UPDATE events SET payload=? WHERE id=?').run(damaged.payload, damaged.id);
    await waitFor(() => observed.some((event) => event.type === 'response.completed'));
    const done = observed.filter((event) => event.type === 'response.output_text.done');
    assert.deepEqual(
      done.map((event) => event.id),
      [damaged.id],
    );
    assert.equal(sha(String(done[0]?.data.text)), sha(text));
    assert.equal(sha(s.store.run(id).output[0]!.text), sha(text));
    assert.equal(driver.calls, 1);
  } finally {
    if (damaged)
      db.prepare('UPDATE events SET payload=? WHERE id=?').run(damaged.payload, damaged.id);
  }
});

const message = 'four durable stream chunks only!';
const firstChunk = message.slice(0, 8);
const storageError = () =>
  Object.assign(Error('fixture: output acknowledgement not available'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });
async function fixture(t: TestContext, splitFirst = false, following?: Promise<void>) {
  const driver = new FixtureModel(() => ({ text: message }));
  if (splitFirst) {
    const call = driver.call.bind(driver);
    t.mock.method(driver, 'call', async (...args: Parameters<typeof call>) => {
      const [agent, messages, signal, delta, controls] = args;
      const result = await call(agent, messages, signal, () => {}, controls);
      delta(firstChunk);
      await (following ?? nextTurn());
      for (const chunk of message.slice(firstChunk.length).match(/.{1,8}/gs) ?? []) delta(chunk);
      return result;
    });
  }
  const s = await setup(driver),
    base = await s.listen();
  t.after(() => s.cleanup());
  s.store.publish('owner', makeBundle(agent()));
  const observed: RunEvent[] = [];
  let id = '';
  const append = s.store.recordOutput.bind(s.store);
  t.mock.method(s.store, 'recordOutput', (...args: Parameters<typeof append>) => {
    if (!id) {
      id = args[0].id;
      s.store.events.on(id, (e: RunEvent) => observed.push(e));
    }
    return append(...args);
  });
  const post = (stream = false) =>
    fetch(base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ model: 'agent/test', input: 'output fixture', stream }),
    });
  return {
    s,
    base,
    post,
    observed,
    runId: () => id,
    key: s.auth.authenticate('Bearer ' + token).keyId!,
  };
}
for (const kind of ['response.output_item.added', 'response.output_text.delta'] as const)
  for (const mode of [
    'commit',
    'rollback',
    'open-rollback',
    'unreadable',
    'delayed-rollback',
    'cancel',
    'conflict',
    'shutdown',
  ] as const)
    test('stream append ' + kind + ' after lost COMMIT: ' + mode, async (t) => {
      const later = kind === 'response.output_text.delta';
      const { s, post, observed, runId, key } = await fixture(t, later);
      const db = s.store.db,
        exec = db.exec.bind(db),
        prepare = s.store.prepare.bind(s.store);
      let armed = false,
        lost = false,
        readable = ['commit', 'rollback', 'open-rollback', 'conflict'].includes(mode);
      db.function('watch_output', () => {
        if (!lost) armed = true;
        return 1;
      });
      db.exec(
        `CREATE TEMP TRIGGER watch_output AFTER INSERT ON events WHEN NEW.type='${kind}'
          ${later ? 'AND EXISTS (SELECT 1 FROM events e WHERE e.run_id=NEW.run_id AND e.type=NEW.type AND e.id<NEW.id)' : ''}
          BEGIN SELECT watch_output(); END`,
      );
      t.mock.method(db, 'exec', (sql: string) => {
        if (sql === 'COMMIT' && armed) {
          armed = false;
          lost = true;
          if (mode !== 'open-rollback')
            exec(mode === 'rollback' || mode === 'delayed-rollback' ? 'ROLLBACK' : sql);
          if (mode === 'conflict')
            db.prepare(
              "UPDATE runs SET payload=json_set(payload,'$.metadata.other_generation','retained') WHERE id=?",
            ).run(runId());
          throw storageError();
        }
        return exec(sql);
      });
      t.mock.method(s.store, 'prepare', (sql: string) => {
        if (lost && !readable && sql.includes(' AS output_confirmed')) throw storageError();
        return prepare(sql);
      });
      const response = await post(),
        body = await response.json(),
        id = runId();
      assert.ok(lost && id);
      assert.equal(s.driver.calls, 1);
      if (!['commit', 'rollback', 'open-rollback'].includes(mode)) {
        assert.equal(response.status, 409);
        assert.equal(body.error.run_id, id);
        assert.equal(response.headers.get('x-should-retry'), 'false');
        assert.equal(
          (await s.request('GET', '/v1/runs/' + id)).json().output_checkpoint_confirmed,
          false,
        );
        assert.equal(s.auth.keyUsage(key).activeRuns, 1);
        assert.deepEqual(
          observed.filter((e) => e.type === 'response.output_text.delta').map((e) => e.data.delta),
          later ? [firstChunk] : [],
        );
        assert.equal(
          observed.some((e) => e.type === 'response.output_item.added'),
          later,
        );
        if (mode === 'shutdown' || mode === 'conflict') {
          await s.kernel.close();
          assert.equal(s.store.run(id).status, 'in_progress');
          assert.equal(s.auth.keyUsage(key).activeRuns, 1);
          if (mode === 'conflict')
            assert.equal(s.store.run(id).metadata.other_generation, 'retained');
          return;
        }
        if (mode === 'cancel')
          assert.equal(
            (await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode,
            409,
          );
        readable = true;
      } else {
        assert.equal(response.status, 200);
        assert.equal(body.status, 'completed');
      }
      await waitFor(() => s.auth.keyUsage(key).activeRuns === 0);
      const run = s.store.run(id),
        history = s.store.history(id),
        deltas = history.filter((e) => e.type === 'response.output_text.delta');
      assert.equal(run.status, mode === 'cancel' ? 'cancelled' : 'completed');
      assert.equal(run.output.length, 1);
      assert.equal(run.output[0]!.text, message);
      assert.equal(deltas.map((e) => e.data.delta).join(''), message);
      assert.deepEqual(
        deltas.map((e) => e.id),
        observed.filter((e) => e.type === 'response.output_text.delta').map((e) => e.id),
      );
      assert.equal(history.filter((e) => e.type === 'response.output_item.added').length, 1);
      assert.equal(history.filter((e) => e.type === 'response.output_item.done').length, 1);
      assert.equal(history.at(-1)!.type, 'response.' + run.status);
      assert.equal(s.driver.calls, 1);
    });

for (const kind of ['response.output_item.added', 'response.output_text.delta'] as const)
  test(
    'accepted text waits for the writer without blocking health or cancellation: ' + kind,
    async (t) => {
      const later = kind === 'response.output_text.delta';
      const { s, base, post, runId } = await fixture(t, later),
        other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
      const append = s.store.recordOutput.bind(s.store);
      let held = false,
        signal: AbortSignal | undefined;
      const execute = s.hub.execute.bind(s.hub);
      t.mock.method(s.hub, 'execute', (...args: Parameters<typeof execute>) => {
        signal = args[2];
        return execute(...args);
      });
      t.mock.method(s.store, 'recordOutput', (...args: Parameters<typeof append>) => {
        if (!held && args[1][0]!.type === kind) {
          other.exec('BEGIN IMMEDIATE');
          held = true;
        }
        return append(...args);
      });
      try {
        const posted = post();
        void posted.catch(() => {});
        await waitFor(() => held);
        const h = await fetch(base + '/health');
        await h.text();
        assert.equal(h.status, 200);
        const cancel = s.request('POST', '/v1/responses/' + runId() + '/cancel');
        void cancel.catch(() => {});
        await waitFor(() => signal?.aborted === true);
        assert.ok(other.isTransaction);
        assert.ok(!s.store.db.isTransaction);
        assert.deepEqual(
          s.store
            .history(runId())
            .filter((e) => e.type === 'response.output_text.delta')
            .map((e) => e.data.delta),
          later ? [firstChunk] : [],
        );
        other.exec('ROLLBACK');
        assert.equal((await (await posted).json()).status, 'cancelled');
        assert.equal((await cancel).json().status, 'cancelled');
        assert.equal(s.store.run(runId()).output[0]?.text, message);
        assert.equal(s.driver.calls, 1);
      } finally {
        if (other.isTransaction) other.exec('ROLLBACK');
        other.close();
      }
    },
  );

test('a durable stream ID with changed data cannot confirm the original delta', async (t) => {
  const { s, post, runId, observed } = await fixture(t),
    db = s.store.db,
    exec = db.exec.bind(db);
  let armed = false;
  db.function('replace_after', () => {
    armed = true;
    return 1;
  });
  db.exec(
    "CREATE TEMP TRIGGER replace_after AFTER INSERT ON events WHEN NEW.type='response.output_text.delta' BEGIN SELECT replace_after(); END",
  );
  t.mock.method(db, 'exec', (sql: string) => {
    exec(sql);
    if (sql === 'COMMIT' && armed) {
      armed = false;
      db.prepare(
        "UPDATE events SET payload=json_set(payload,'$.delta','replacement') WHERE run_id=? AND type='response.output_text.delta'",
      ).run(runId());
      throw storageError();
    }
  });
  const r = await post(true),
    stream = await r.text();
  assert.ok(stream.includes('effect_outcome_unknown'));
  assert.ok(!stream.includes('event: response.output_text.delta'));
  assert.ok(!stream.includes('response.completed'));
  assert.ok(!observed.some((e) => e.type === 'response.output_text.delta'));
  assert.equal(s.store.run(runId()).status, 'in_progress');
});

test('a queued output producer cannot append to or finalize a replacement snapshot', async (t) => {
  const { s, post, runId } = await fixture(t),
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite')),
    append = s.store.recordOutput.bind(s.store);
  let injected = false;
  try {
    t.mock.method(s.store, 'recordOutput', (...args: Parameters<typeof append>) => {
      if (injected) return append(...args);
      injected = true;
      other.exec('BEGIN IMMEDIATE');
      other
        .prepare(
          "UPDATE runs SET payload=json_set(payload,'$.metadata.superseded','retained') WHERE id=?",
        )
        .run(args[0].id);
      const wait = append(...args);
      other.exec('COMMIT');
      return wait;
    });
    const r = await post();
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error.run_id, runId());
    const saved = s.store.run(runId());
    assert.equal(saved.metadata.superseded, 'retained');
    assert.deepEqual(saved.output, []);
    assert.equal(saved.status, 'in_progress');
    assert.equal(s.driver.calls, 1);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  }
});

test('a trigger that silently changes inserted text cannot deliver it as the intended batch', async (t) => {
  const { s, post, runId, observed } = await fixture(t);
  s.store.db.exec(
    "CREATE TEMP TRIGGER substitute AFTER INSERT ON events WHEN NEW.type='response.output_text.delta' BEGIN UPDATE events SET payload=json_set(payload,'$.delta','wrong') WHERE id=NEW.id; END",
  );
  const r = await post();
  assert.equal((await r.json()).status, 'failed');
  assert.equal(s.store.run(runId()).error?.code, 'persistence_failed');
  assert.ok(!observed.some((e) => e.type === 'response.output_text.delta'));
  assert.ok(!s.store.history(runId()).some((e) => e.type === 'response.output_text.delta'));
  assert.ok(!s.store.history(runId()).some((e) => e.type === 'response.output_item.added'));
});

test('the first text reaches SSE before the producer continues, and reconnect replays only the rest', async (t) => {
  const following = Promise.withResolvers<void>();
  const { s, base, post, runId, observed } = await fixture(t, true, following.promise);
  const response = await post(true);
  const reader = response.body!.getReader();
  try {
    const decoder = new TextDecoder();
    let wire = '';
    while (!wire.includes('event: response.output_text.delta\n')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, wire);
      wire += decoder.decode(chunk.value, { stream: true });
    }
    const first = observed.find((e) => e.type === 'response.output_text.delta');
    assert.ok(first);
    assert.equal(first.data.delta, firstChunk);
    const open = observed.filter(
      (e) => e.type === 'response.output_item.added' || e.type === 'response.content_part.added',
    );
    assert.deepEqual(
      open.map((e) => e.type),
      ['response.output_item.added', 'response.content_part.added'],
    );
    assert.ok(open.every((e) => e.id < first.id));
    const page = await s.request('GET', `/v1/runs/${runId()}/output`);
    assert.equal(page.statusCode, 200, page.body);
    assert.equal(page.json().text, firstChunk);
    assert.equal(page.json().done, false);
    await reader.cancel();
    const reattached = await fetch(base + `/v1/runs/${runId()}/events`, {
      headers: { authorization: 'Bearer ' + token, 'last-event-id': String(first.id) },
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(reattached.status, 200);
    following.resolve();
    const resumed = (await reattached.text())
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as RunEvent);
    assert.ok(resumed.length && resumed.every((e) => e.id > first.id));
    assert.equal(
      resumed
        .filter((e) => e.type === 'response.output_text.delta')
        .map((e) => e.data.delta)
        .join(''),
      message.slice(firstChunk.length),
    );
    assert.equal(resumed.at(-1)?.type, 'response.completed');
    assert.equal(s.driver.calls, 1);
  } finally {
    following.resolve();
    await reader.cancel();
  }
});

test('stalled control frames are bounded without dropping already accepted text', async (t) => {
  const { s } = await fixture(t);
  const submitted = s.kernel.submit(
      principal,
      invocationSchema.parse({ agent: 'agent/test', input: 'baseline' }),
    ),
    run = await s.kernel.wait(submitted.id);
  const other = new DatabaseSync(path.join(s.store.root, 'state.sqlite')),
    faults: string[] = [];
  const sink = new RunTextSink(
    s.store,
    run,
    () => false,
    (fault) => {
      faults.push(fault.code);
    },
  );
  try {
    other.exec('BEGIN IMMEDIATE');
    sink.emit('accepted text');
    assert.throws(() => sink.control({ detail: 'x'.repeat(1024 * 1024) }, () => {}), {
      code: 'node_backpressure',
    });
    const waiting = Array.from({ length: 64 }, () => sink.control({}, () => {}));
    assert.throws(() => sink.control({}, () => {}), { code: 'node_backpressure' });
    other.exec('ROLLBACK');
    await Promise.all(waiting);
    assert.deepEqual(faults, ['node_backpressure', 'node_backpressure']);
    assert.equal(run.output.at(-1)!.text, 'accepted text');
    assert.equal(
      sink.control({}, () => 42),
      42,
    );
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  }
});

test('an uncontended native item seal leaves a legal following frame on the immediate path', async (t) => {
  const { s } = await fixture(t),
    submitted = s.kernel.submit(
      principal,
      invocationSchema.parse({ agent: 'agent/test', input: 'seal baseline' }),
    );
  const completed = await s.kernel.wait(submitted.id);
  const run = {
    ...completed,
    id: 'resp_ready_seal',
    sessionId: 'session_ready_seal',
    status: 'in_progress' as const,
    output: [],
  };
  s.store.createRun(run);
  s.store.runCheckpoints.track(run);
  try {
    s.store.checkpoint(run, []);
    const sink = new RunTextSink(
      s.store,
      run,
      () => false,
      (e) => {
        throw e;
      },
    );
    sink.emit('before action');
    const payload = { input: 'x'.repeat(1024 * 1024 + 1) };
    assert.equal(
      sink.control(
        payload,
        (d) => d === payload,
        (events) => s.store.checkpointOutput(run, events),
      ),
      true,
    );
    assert.equal(s.store.run(run.id).output[0]?.status, 'completed');
  } finally {
    s.store.runCheckpoints.release(run);
  }
});

test('text emitted by a reentrant observer cannot overtake an item being sealed', async (t) => {
  const { s } = await fixture(t),
    submitted = s.kernel.submit(
      principal,
      invocationSchema.parse({ agent: 'agent/test', input: 'reentrant baseline' }),
    ),
    run = await s.kernel.wait(submitted.id);
  const sink = new RunTextSink(
    s.store,
    run,
    () => false,
    (fault) => {
      throw fault;
    },
  );
  s.store.events.on(run.id, (e: RunEvent) => {
    if (e.data.delta === 'before split') {
      sink.emit('after split');
      void sink.flush();
    }
  });
  sink.emit('before split');
  await sink.split((events) => s.store.checkpoint(run, events));
  s.store.checkpoint(run, await sink.finish('completed'));
  const items = s.store.run(run.id).output.slice(-2);
  assert.deepEqual(
    items.map((m) => m.text),
    ['before split', 'after split'],
  );
  const history = s.store.history(run.id);
  const done = history.find(
    (e) =>
      e.type === 'response.output_item.done' && (e.data.item as { id: string }).id === items[0]!.id,
  );
  const next = history.find(
    (e) =>
      e.type === 'response.output_item.added' &&
      (e.data.item as { id: string }).id === items[1]!.id,
  );
  assert.ok(done && next && done.id < next.id);
});

test('writer contention preserves native text, progress, and the split into a second item', async (t) => {
  const { s } = await fixture(t);
  const run = s.kernel.submit(
    principal,
    invocationSchema.parse({ agent: 'agent/test', input: 'completed baseline' }),
  );
  const saved = await s.kernel.wait(run.id),
    other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  const sink = new RunTextSink(
    s.store,
    saved,
    () => false,
    (error) => {
      throw error;
    },
  );
  try {
    other.exec('BEGIN IMMEDIATE');
    sink.emit('before ');
    const meta = { marker: true };
    const progress = sink.control(meta, (details) =>
      s.store.emit(saved.id, 'tool.progress', details),
    );
    meta.marker = false;
    sink.emit('tool');
    const split = sink.split((events) => s.store.checkpoint(saved, events));
    sink.emit('after');
    const end = sink.finish('completed');
    other.exec('ROLLBACK');
    await progress;
    await split;
    s.store.checkpoint(saved, await end);
    const items = s.store.run(saved.id).output;
    assert.deepEqual(
      items.slice(-2).map((x) => [x.text, x.status]),
      [
        ['before tool', 'completed'],
        ['after', 'completed'],
      ],
    );
    const sequence = s.store
      .history(saved.id)
      .filter((e) => e.type === 'response.output_text.delta' || e.data.marker)
      .map((e) => e.data.delta ?? 'progress');
    assert.deepEqual(sequence.slice(-4), ['before ', 'progress', 'tool', 'after']);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
  }
});
