import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunEvent } from '../src/core/contracts.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, setup, token, waitFor } from './helpers.js';

const io = () =>
  Object.assign(new Error('fixture: actual terminal COMMIT lost its acknowledgement'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 10,
  });
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
const request = { model: 'agent/test', input: 'terminal publication fixture' };
test('a silently removed terminal event cannot announce completion or run the producer again', async () => {
  const s = await setup();
  try {
    s.store.publish('owner', makeBundle(agent()));
    s.store.db.exec(
      "CREATE TEMP TRIGGER hide_completion AFTER INSERT ON main.events WHEN NEW.type='response.completed' BEGIN DELETE FROM events WHERE id=NEW.id; END",
    );
    const response = await s.request('POST', '/v1/responses', request),
      run = s.store.run(response.json().id);
    assert.equal(run.status, 'failed');
    assert.equal(run.error?.code, 'persistence_failed');
    assert.deepEqual(
      s.store
        .history(run.id)
        .filter((e) => ['response.failed', 'response.completed'].includes(e.type))
        .map((e) => e.type),
      ['response.failed'],
    );
    assert.equal(s.driver.calls, 1);
  } finally {
    await s.cleanup();
  }
});
test('a failing advisory wake after COMMIT cannot reverse the terminal state', async () => {
  const s = await setup();
  let wakes = 0;
  try {
    s.store.publish('owner', makeBundle(agent()));
    s.store.stageWebhook = (_r, e) =>
      e.type === 'response.completed'
        ? () => {
            wakes++;
            throw Error('fixture wake failed');
          }
        : undefined;
    const response = await s.request('POST', '/v1/responses', request),
      run = s.store.run(response.json().id);
    assert.equal(run.status, 'completed');
    assert.equal(wakes, 1);
    assert.equal(s.driver.calls, 1);
    assert.equal(s.store.history(run.id).filter((e) => e.type === 'response.completed').length, 1);
  } finally {
    await s.cleanup();
  }
});
for (const mode of [
  'committed',
  'rolled-back',
  'delayed-rollback',
  'advanced-sequence',
  'unreadable',
  'missing-event',
  'shutdown',
] as const)
  test(
    'terminal publication wakes real HTTP and SSE observers only with the original facts: ' + mode,
    async (t) => {
      const started = Promise.withResolvers<void>(),
        allow = Promise.withResolvers<void>();
      const s = await setup(
        new FixtureModel(async () => {
          started.resolve();
          await allow.promise;
          return { text: 'one result' };
        }),
      );
      const base = await s.listen(),
        db = s.store.db,
        exec = db.exec.bind(db),
        prepare = s.store.prepare.bind(s.store),
        ctl = new AbortController();
      const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(30_000)]);
      const key = s.auth.authenticate(headers.authorization).keyId!;
      let armed = false,
        lost = false,
        tries = 0,
        allowed = mode !== 'unreadable' && mode !== 'shutdown' && mode !== 'delayed-rollback',
        wakes = 0,
        hookAttempts = 0;
      let deleted:
        { id: number; run_id: string; type: string; time: number; payload: string } | undefined;
      let attemptedEvent: RunEvent | undefined;
      db.function('terminal_write', () => {
        armed = true;
        tries++;
        return 1;
      });
      db.exec(
        "CREATE TEMP TRIGGER mark_done AFTER INSERT ON main.events WHEN NEW.type='response.completed' BEGIN SELECT terminal_write(); END",
      );
      t.mock.method(db, 'exec', (sql: string) => {
        if (armed && sql === 'COMMIT') {
          armed = false;
          if (!lost) {
            exec(
              ['rolled-back', 'delayed-rollback', 'advanced-sequence'].includes(mode)
                ? 'ROLLBACK'
                : sql,
            );
            lost = true;
            if (mode === 'advanced-sequence')
              exec(
                `INSERT INTO events(run_id,type,time,payload) SELECT id,'tool.progress',1,'{}' FROM runs WHERE status='in_progress' LIMIT 1`,
              );
            if (mode === 'missing-event') {
              deleted = db
                .prepare("SELECT * FROM events WHERE type='response.completed'")
                .get() as typeof deleted;
              exec("DELETE FROM events WHERE type='response.completed'");
            }
            throw io();
          }
        }
        return exec(sql);
      });
      t.mock.method(s.store, 'prepare', (sql: string) => {
        if (lost && !allowed && sql.startsWith('SELECT 1 AS terminal_confirmed')) throw io();
        return prepare(sql);
      });
      const original = s.store.stageWebhook;
      s.store.stageWebhook = (run, e) => {
        const wake = original?.(run, e);
        if (e.type !== 'response.completed') return wake;
        attemptedEvent = e;
        hookAttempts++;
        return () => {
          wakes++;
          wake?.();
        };
      };
      s.store.publish('owner', makeBundle(agent()));
      const post = fetch(base + '/v1/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        signal,
      });
      void post.catch(() => {});
      try {
        await started.promise;
        const [running] = s.store.allRuns(['in_progress']);
        const id = running!.id;
        const live: number[] = [],
          payloads: string[] = [];
        s.store.events.on(id, (e: RunEvent) => {
          if (e.type === 'response.completed') {
            live.push(e.id);
            payloads.push(JSON.stringify(e.data));
          }
        });
        const secondary = fetch(base + '/v1/runs/' + id + '/wait', { headers, signal });
        void secondary.catch(() => {});
        const stream = await fetch(base + '/v1/runs/' + id + '/events', { headers, signal }),
          text = stream.text();
        void text.catch(() => {});
        assert.equal(stream.status, 200);
        allow.resolve();
        const [r, wait, wire] = await Promise.all([post, secondary, text]),
          body = await r.json();
        const ok = mode === 'committed' || mode === 'rolled-back';
        assert.equal(r.status, ok ? 200 : 409);
        assert.equal(wait.status, ok ? 200 : 409);
        await wait.text();
        if (ok) {
          assert.equal(body.status, 'completed');
          assert.equal(body.output[0].content[0].text, 'one result');
          assert.match(wire, /event: response\.completed/);
          assert.equal((wire.match(/^event: response\.completed$/gm) ?? []).length, 1);
        } else {
          assert.equal(body.error.code, 'effect_outcome_unknown');
          assert.equal(body.error.run_id, id);
          assert.equal(r.headers.get('x-should-retry'), 'false');
          assert.doesNotMatch(wire, /event: response\.completed/);
          assert.match(wire, /event: error/);
          assert.deepEqual(live, []);
          assert.equal(wakes, 0);
          assert.equal(s.auth.keyUsage(key).activeRuns, 1);
          const late = await s.request('GET', '/v1/responses/' + id);
          assert.equal(late.statusCode, 409);
          const state = await s.request('GET', '/v1/runs/' + id + '/state');
          assert.equal(state.statusCode, 409);
          assert.equal(state.json().error.code, 'effect_outcome_unknown');
          const diagnostic = await s.request('GET', '/v1/runs/' + id);
          assert.equal(diagnostic.json().terminal_commit_confirmed, false);
          assert.equal((await s.request('GET', '/health')).statusCode, 200);
          if (mode === 'unreadable')
            attemptedEvent!.data = { response: { status: 'altered-in-memory' } };
          if (mode === 'shutdown' || mode === 'advanced-sequence') {
            await s.kernel.close();
            assert.equal(wakes, 0);
            assert.equal(s.auth.keyUsage(key).activeRuns, 1);
            assert.equal(tries, 1);
            assert.equal(s.driver.calls, 1);
            return;
          }
          if (deleted) {
            exec('DROP TRIGGER mark_done');
            db.prepare('INSERT INTO events(id,run_id,type,time,payload) VALUES(?,?,?,?,?)').run(
              deleted.id,
              deleted.run_id,
              deleted.type,
              deleted.time,
              deleted.payload,
            );
          }
          allowed = true;
        }
        await waitFor(() => s.auth.keyUsage(key).activeRuns === 0);
        assert.equal(wakes, 1);
        assert.equal(s.driver.calls, 1);
        const terminal = s.store.history(id).filter((e) => e.type === 'response.completed');
        assert.equal(terminal.length, 1);
        assert.deepEqual(live, [terminal[0]!.id]);
        assert.deepEqual(payloads, [JSON.stringify(terminal[0]!.data)]);
        assert.equal(tries, ['rolled-back', 'delayed-rollback'].includes(mode) ? 2 : 1);
        assert.equal(hookAttempts, tries);
        if (ok)
          assert.ok(wire.includes('id: ' + terminal[0]!.id + '\nevent: response.completed\n'));
        assert.equal((await s.request('GET', '/v1/responses/' + id)).json().status, 'completed');
        const resumed = await fetch(
          base + '/v1/runs/' + id + '/events?after=' + (terminal[0]!.id - 1),
          { headers, signal },
        );
        assert.deepEqual((await resumed.text()).match(/^event: .*$/gm), [
          'event: response.completed',
        ]);
        assert.equal(s.store.events.listenerCount('terminal-unconfirmed:' + id), 0);
      } finally {
        allow.resolve();
        ctl.abort();
        await s.cleanup();
      }
    },
  );
