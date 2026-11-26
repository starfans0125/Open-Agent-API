import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { capabilitySchema } from '../src/core/contracts.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, principal, setup, token, waitFor } from './helpers.js';
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
const payload = { model: 'agent/test', input: 'local model checkpoint fixture' };
const io = () =>
  Object.assign(new Error('fixture: lost model checkpoint acknowledgement'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });

for (const mode of [
  'prompt',
  'long-prompt',
  'shared-prompt',
  'route',
  'credential',
  'file',
  'async-check',
  'cancel',
  'replaced',
] as const)
  test('the actual model handoff matches its prepared request: ' + mode, async (t) => {
    const { s, post, handed, turns } = await fixture(t),
      execute = s.hub.execute.bind(s.hub);
    let id = '',
      tailReads = 0;
    t.mock.method(s.hub, 'execute', (...args: Parameters<typeof execute>) => {
      const work = args[0],
        original = args[4]?.onStart;
      if (work.kind === 'model' && original) {
        id = work.context.runId;
        args[4] = {
          ...args[4],
          ...(mode === 'async-check'
            ? { checkRequest: (async () => {}) as unknown as () => undefined }
            : {}),
          onStart: async (node, fence) => {
            await original(node, fence);
            if (mode === 'prompt') work.messages = [{ role: 'user', content: 'different fixture' }];
            if (mode === 'long-prompt')
              work.messages = [
                {
                  role: 'user',
                  content: 'x'.repeat(16_384),
                  providerItems: [
                    {
                      get tail() {
                        tailReads++;
                        return 1;
                      },
                    },
                  ],
                },
              ];
            if (mode === 'route') work.agent = { ...work.agent, model: 'other' };
            if (mode === 'credential') work.credential = { apiKey: 'fixture-only' };
            if (mode === 'file')
              work.context.files = [
                { id: 'fixture', name: 'local', content: 'YQ==', sha256: 'fixture' },
              ];
            if (mode === 'cancel')
              fence.verifyAtHandoff(() => {
                void s.kernel.cancel(principal, id);
              });
            if (mode === 'shared-prompt')
              fence.verifyAtHandoff(() => {
                work.messages[1]!.content = 'not the committed fixture';
                return undefined;
              });
            if (mode === 'replaced')
              s.store.db
                .prepare(
                  "UPDATE runs SET payload=json_set(payload,'$.metadata.fixture_newer','retained') WHERE id=?",
                )
                .run(id);
          },
        };
      }
      return execute(...args);
    });
    const response = await post(),
      body = await response.json();
    assert.ok(id);
    assert.equal(handed(), 0);
    assert.equal(tailReads, 0, 'a changed prompt stops at its originally admitted size');
    assert.equal(turns.length, 0);
    const saved = s.store.run(id);
    assert.equal(saved.checkpoint.marks!.at(-1)!.dispatched, undefined);
    assert.equal(saved.usage?.total_tokens ?? 0, 0);
    if (mode === 'replaced') {
      assert.equal(response.status, 409);
      assert.equal(body.error.run_id, id);
      assert.equal(saved.metadata.fixture_newer, 'retained');
      assert.equal(
        (await s.request('GET', '/v1/runs/' + id)).json().model_checkpoint_confirmed,
        false,
      );
    } else {
      assert.equal(saved.status, mode === 'cancel' ? 'cancelled' : 'failed');
      assert.equal(saved.metadata['oaa.usage_complete'], undefined);
      if (mode === 'shared-prompt') {
        assert.equal(saved.error?.code, 'persistence_failed');
        assert.ok(saved.checkpoint.messages.some((m) => m.content.includes(payload.input)));
        assert.ok(
          !saved.checkpoint.messages.some((m) => m.content.includes('not the committed fixture')),
        );
      }
    }
  });

test('an oversized uncommitted input is not written back with its admission failure', async (t) => {
  const { s, post, handed } = await fixture(t);
  const prepare = s.store.modelTurns.prepare.bind(s.store.modelTurns);
  let id = '';
  t.mock.method(s.store.modelTurns, 'prepare', (...args: Parameters<typeof prepare>) => {
    id = args[0].id;
    args[0].checkpoint.messages = [{ role: 'user', content: 'x'.repeat(2_000_001) }];
    return prepare(...args);
  });
  const res = await post();
  await res.arrayBuffer();
  const saved = s.store.run(id);
  assert.equal(saved.error?.code, 'context_limit');
  assert.equal(handed(), 0);
  assert.equal(saved.checkpoint.marks?.length ?? 0, 0);
  assert.ok(saved.checkpoint.messages.some((m) => m.content.includes(payload.input)));
});

test('a changed live conversation after preparation cannot replace the committed prompt', async (t) => {
  const { s, post, handed } = await fixture(t);
  const prepare = s.store.modelTurns.prepare.bind(s.store.modelTurns);
  let id = '';
  t.mock.method(s.store.modelTurns, 'prepare', async (...args: Parameters<typeof prepare>) => {
    const ticket = await prepare(...args);
    id = args[0].id;
    args[0].checkpoint.messages = [{ role: 'user', content: 'not the committed fixture' }];
    return ticket;
  });
  const res = await post();
  await res.arrayBuffer();
  assert.equal(handed(), 0);
  const saved = s.store.run(id);
  assert.equal(res.status, 409);
  assert.equal(saved.status, 'in_progress');
  assert.equal(s.store.terminalPublications.issue(id)?.boundary, 'model');
  assert.ok(
    !saved.checkpoint.messages.some((m) => m.content.includes('not the committed fixture')),
  );
  assert.ok(saved.checkpoint.messages.some((m) => m.content.includes(payload.input)));
  assert.equal(saved.checkpoint.marks?.at(-1)?.dispatched, undefined);
});

for (const window of ['before-write', 'after-commit'] as const)
  test('a returned model answer may not advance a superseded run: ' + window, async (t) => {
    const { s, post, handed, count } = await fixture(t),
      other = new DatabaseSync(path.join(s.store.root, 'state.sqlite')),
      original = s.store.modelTurns.finish.bind(s.store.modelTurns);
    const replace = (id: string) =>
      other
        .prepare(
          "UPDATE runs SET payload=json_set(payload,'$.metadata.fixture_newer','retained') WHERE id=?",
        )
        .run(id);
    try {
      t.mock.method(s.store.modelTurns, 'finish', (...args: Parameters<typeof original>) => {
        const id = args[0].id;
        if (window === 'before-write') {
          other.exec('BEGIN IMMEDIATE');
          replace(id);
          const queued = original(...args);
          other.exec('COMMIT');
          return queued;
        }
        s.store.events.once('summary', () => replace(id));
        return original(...args);
      });
      const response = await post(),
        body = await response.json();
      assert.equal(response.status, 409);
      const saved = s.store.run(body.error.run_id);
      assert.equal(saved.metadata.fixture_newer, 'retained');
      assert.equal(saved.status, 'in_progress');
      assert.equal(saved.checkpoint.phase, window === 'before-write' ? 'model' : 'tools');
      assert.equal(saved.usage?.total_tokens ?? 0, window === 'before-write' ? 0 : 15);
      assert.equal(handed(), 1);
      assert.equal(count(), 0);
    } finally {
      if (other.isTransaction) other.exec('ROLLBACK');
      other.close();
    }
  });

async function fixture(t: TestContext) {
  const turns: string[][] = [];
  const s = await setup(
      new FixtureModel((_a, messages) => {
        turns.push(messages.map((m) => m.role));
        return messages.some((m) => m.role === 'tool')
          ? { text: 'verified answer' }
          : { calls: [{ id: 'one', name: 'count', arguments: {} }] };
      }),
    ),
    base = await s.listen();
  const stop = new AbortController(),
    signal = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]);
  t.after(async () => {
    stop.abort();
    await s.cleanup();
  });
  const cap = capabilitySchema.parse({
    id: 'fixture/model-output',
    version: '1',
    description: 'fixture counter',
    placement: 'host-bound',
    nodeId: 'local',
    effect: 'write',
    inputSchema: { type: 'object' },
  });
  s.runtime.config.tools.push({
    reference: 'count',
    capability: cap,
    handler: { kind: 'read_directory', root: s.dir },
  });
  let count = 0,
    handed = 0;
  s.runtime.handlers.set('count', async () => ({ value: ++count }));
  const execute = s.runtime.execute.bind(s.runtime);
  t.mock.method(s.runtime, 'execute', (...args: Parameters<typeof execute>) => {
    if (args[0].kind === 'model') handed++;
    return execute(...args);
  });
  s.store.publish(
    'owner',
    makeBundle(
      agent({
        tools: [{ name: 'count', capability: cap, handler: { kind: 'node', reference: 'count' } }],
      }),
    ),
  );
  const post = () =>
    fetch(base + '/v1/responses', {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify(payload),
    });
  return {
    s,
    base,
    post,
    turns,
    count: () => count,
    handed: () => handed,
    key: s.auth.authenticate(headers.authorization).keyId!,
  };
}
for (const boundary of ['prepare', 'reply'] as const)
  for (const mode of [
    'committed',
    'rolled-back',
    'unreadable',
    'delayed-rollback',
    'cancel',
    'conflict',
    'shutdown',
  ] as const)
    test('model ' + boundary + ' commit: ' + mode, async (t) => {
      const { s, base, post, turns, count, handed, key } = await fixture(t),
        db = s.store.db,
        exec = db.exec.bind(db),
        prepare = s.store.prepare.bind(s.store);
      let armed = false,
        lost = false,
        writes = 0,
        readable = mode === 'committed' || mode === 'rolled-back' || mode === 'conflict';
      const when =
        boundary === 'prepare'
          ? "json_extract(NEW.payload,'$.checkpoint.turn')=0 AND json_extract(NEW.payload,'$.checkpoint.marks[#-1].receipt') IS NOT json_extract(OLD.payload,'$.checkpoint.marks[#-1].receipt')"
          : "json_extract(NEW.payload,'$.checkpoint.turn')=1 AND json_extract(OLD.payload,'$.checkpoint.turn')=0 AND json_extract(NEW.payload,'$.checkpoint.phase')='tools'";
      db.function('mark_model_write', () => {
        armed = true;
        writes++;
        return 1;
      });
      db.exec(
        "CREATE TEMP TRIGGER watch_model AFTER UPDATE OF payload ON main.runs WHEN NEW.status='in_progress' AND " +
          when +
          ' BEGIN SELECT mark_model_write(); END',
      );
      t.mock.method(db, 'exec', (sql: string) => {
        if (sql === 'COMMIT' && armed) {
          armed = false;
          if (!lost) {
            exec(mode === 'rolled-back' || mode === 'delayed-rollback' ? 'ROLLBACK' : sql);
            lost = true;
            if (mode === 'conflict')
              exec(
                "UPDATE runs SET payload=json_set(payload,'$.metadata.fixture_newer','retained') WHERE status='in_progress'",
              );
            throw io();
          }
        }
        return exec(sql);
      });
      t.mock.method(s.store, 'prepare', (sql: string) => {
        if (lost && !readable && sql.startsWith('SELECT 1 AS model_confirmed')) throw io();
        return prepare(sql);
      });
      const reply = await post(),
        body = await reply.json();
      const immediate = mode === 'committed' || mode === 'rolled-back',
        id = immediate ? body.id : body.error.run_id;
      assert.ok(lost);
      assert.ok(id);
      assert.equal(reply.status, immediate ? 200 : 409);
      if (!immediate) {
        assert.equal(body.error.code, 'effect_outcome_unknown');
        assert.equal(reply.headers.get('x-should-retry'), 'false');
        const waiting = await s.request('GET', '/v1/runs/' + id);
        assert.equal(waiting.json().model_checkpoint_confirmed, false);
        assert.equal((await s.request('GET', '/v1/responses/' + id)).statusCode, 409);
        const h = await fetch(base + '/health');
        assert.equal(h.status, 200);
        await h.text();
        assert.equal(turns.length, boundary === 'prepare' ? 0 : 1);
        assert.equal(handed(), turns.length);
        assert.equal(count(), 0);
        assert.equal(s.auth.keyUsage(key).activeRuns, 1);
        if (mode === 'shutdown' || mode === 'conflict') {
          await s.kernel.close();
          assert.equal(s.store.run(id).status, 'in_progress');
          assert.equal(writes, 1);
          assert.equal(s.auth.keyUsage(key).activeRuns, 1);
          if (mode === 'conflict') assert.equal(s.store.run(id).metadata.fixture_newer, 'retained');
          return;
        }
        if (mode === 'cancel')
          assert.equal(
            (await s.request('POST', '/v1/responses/' + id + '/cancel')).statusCode,
            409,
          );
        readable = true;
      }
      await waitFor(() => s.auth.keyUsage(key).activeRuns === 0);
      const saved = s.store.run(id);
      assert.equal(saved.status, mode === 'cancel' ? 'cancelled' : 'completed');
      assert.equal(count(), mode === 'cancel' ? 0 : 1);
      assert.equal(turns.length, mode === 'cancel' ? (boundary === 'prepare' ? 0 : 1) : 2);
      assert.equal(handed(), turns.length);
      assert.equal(saved.usage?.total_tokens ?? 0, 15 * turns.length);
      assert.equal(writes, mode === 'rolled-back' || mode === 'delayed-rollback' ? 2 : 1);
      if (mode !== 'cancel') {
        assert.equal(saved.output.at(-1)?.text, 'verified answer');
        assert.equal(saved.checkpoint.turn, 2);
        assert.ok(!turns[0]!.includes('tool') && turns[1]!.includes('tool'));
        const stamps = saved.checkpoint.marks!.map((m) => m.receipt);
        assert.ok(stamps.every(Boolean));
        assert.equal(new Set(stamps).size, 2);
        assert.ok(s.store.timelineSource(id, saved.owner).marks.every((m) => !('receipt' in m)));
      }
    });

for (const boundary of ['prepare', 'reply'] as const)
  test('a locked model ' + boundary + ' yields to HTTP cancellation', async (t) => {
    const { s, base, post, handed, count } = await fixture(t),
      other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
    let id = '',
      running: AbortSignal | undefined;
    const turns = s.store.modelTurns;
    const prepare = turns.prepare.bind(turns);
    t.mock.method(turns, 'prepare', (...args: Parameters<typeof prepare>) => {
      running = args[5];
      if (boundary === 'prepare' && !id) {
        id = args[0].id;
        other.exec('BEGIN IMMEDIATE');
      }
      return prepare(...args);
    });
    if (boundary === 'reply') {
      const original = turns.finish.bind(turns);
      t.mock.method(turns, 'finish', (...args: Parameters<typeof original>) => {
        if (!id) {
          id = args[0].id;
          other.exec('BEGIN IMMEDIATE');
        }
        return original(...args);
      });
    }
    try {
      const posted = post();
      void posted.catch(() => {});
      await waitFor(() => !!id);
      const health = await fetch(base + '/health');
      assert.equal(health.status, 200);
      await health.text();
      const cancelled = s.request('POST', '/v1/responses/' + id + '/cancel');
      void cancelled.catch(() => {});
      await waitFor(() => running?.aborted === true);
      assert.ok(other.isTransaction);
      assert.equal(s.store.db.isTransaction, false);
      assert.equal(handed(), boundary === 'prepare' ? 0 : 1);
      assert.equal(count(), 0);
      other.exec('ROLLBACK');
      assert.equal((await (await posted).json()).status, 'cancelled');
      assert.equal((await cancelled).json().status, 'cancelled');
      const saved = s.store.run(id);
      assert.equal(saved.usage?.total_tokens ?? 0, boundary === 'prepare' ? 0 : 15);
      assert.equal(count(), 0);
    } finally {
      if (other.isTransaction) other.exec('ROLLBACK');
      other.close();
    }
  });
