import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { installApprovalIndexes } from '../src/store/approval-rows.js';
import {
  installRunStateIndexes,
  runPendingActions,
  runStepCounts,
} from '../src/store/run-state-rows.js';

test('run state counts use the status index and see changes without decoding step arguments', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'CREATE TABLE steps(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,payload TEXT NOT NULL); CREATE INDEX step_run ON steps(run_id); CREATE TABLE approvals(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,owner TEXT NOT NULL,payload TEXT NOT NULL)',
    );
    const insert = db.prepare('INSERT INTO steps VALUES(?,?,?)');
    insert.run(
      'one',
      'run',
      JSON.stringify({ status: 'pending', arguments: { value: 'x'.repeat(262144) } }),
    );
    insert.run('two', 'run', JSON.stringify({ status: 'pending' }));
    insert.run('other', 'foreign', JSON.stringify({ status: 'failed' }));
    insert.run('bad', 'broken', '{');
    installRunStateIndexes(db);
    let sql = '';
    const catalog = {
      prepare(query: string) {
        sql = query;
        return db.prepare(query);
      },
    };
    assert.deepEqual(runStepCounts(catalog, 'run'), { pending: 2 });
    assert.match(
      db
        .prepare('EXPLAIN QUERY PLAN ' + sql)
        .all('run')
        .map((row) => row.detail)
        .join('\n'),
      /SEARCH steps USING INDEX step_run_status \(run_id=\?\)/,
    );
    db.exec("UPDATE steps SET payload=json_set(payload,'$.status','completed') WHERE id='one'");
    assert.deepEqual(runStepCounts(catalog, 'run'), { completed: 1, pending: 1 });
    db.exec("DELETE FROM steps WHERE id='two'");
    assert.deepEqual(runStepCounts(catalog, 'run'), { completed: 1 });
    assert.throws(() => runStepCounts(catalog, 'broken'), { code: 'persistence_failed' });
  } finally {
    db.close();
  }
});

test('run state skips historical approval payloads but does not hide an unreadable approval', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'CREATE TABLE steps(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,payload TEXT NOT NULL); CREATE TABLE approvals(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,owner TEXT NOT NULL,payload TEXT NOT NULL)',
    );
    installApprovalIndexes(db);
    installRunStateIndexes(db);
    const put = db.prepare('INSERT INTO approvals VALUES(?,?,?,?)');
    put.run(
      'old',
      'run',
      'owner',
      JSON.stringify({ status: 'expired', detail: { value: 'x'.repeat(262144) } }),
    );
    put.run(
      'a',
      'run',
      'owner',
      JSON.stringify({ status: 'pending', kind: 'client_tool', expiresAt: 90 }),
    );
    put.run(
      'b',
      'run',
      'owner',
      JSON.stringify({ status: 'pending', kind: 'tool', expiresAt: 10 }),
    );
    put.run('bad', 'other', 'owner', '{');
    let sql = '';
    const catalog = {
      prepare(query: string) {
        sql = query;
        return db.prepare(query);
      },
    };
    assert.deepEqual(
      runPendingActions(catalog, 'run').map((row) => ({ ...row })),
      [
        { id: 'a', kind: 'client_tool', expires: 90 },
        { id: 'b', kind: 'tool', expires: 10 },
      ],
    );
    const plan = () =>
      db
        .prepare('EXPLAIN QUERY PLAN ' + sql)
        .all('run')
        .map((row) => row.detail)
        .join('\n');
    assert.match(plan(), /SEARCH approvals USING INDEX approval_pending_run/);
    assert.throws(() => runPendingActions(catalog, 'other'), { code: 'persistence_failed' });
    assert.match(plan(), /SEARCH approvals USING INDEX approval_unreadable_run/);
  } finally {
    db.close();
  }
});
