import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  findPendingRelayApproval,
  installApprovalIndexes,
  type Approval,
} from '../src/store/approval-rows.js';

test('pending relay lookup is indexed and scoped to owner, run, kind, and current status', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'CREATE TABLE approvals(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,owner TEXT NOT NULL,payload TEXT NOT NULL)',
    );
    const put = (id: string, overrides: Partial<Approval>) => {
      const row: Approval = {
        id,
        owner: 'owner',
        runId: 'run',
        stepId: id,
        kind: 'client_tool',
        status: 'pending',
        detail: { relay_call_id: 'relay-1' },
        expiresAt: 0,
        ...overrides,
      };
      db.prepare('INSERT INTO approvals VALUES(?,?,?,?)').run(
        row.id,
        row.runId,
        row.owner,
        JSON.stringify(row),
      );
    };
    put('historical', { status: 'approved' });
    put('wrong-kind', { kind: 'tool' });
    put('different-run', { runId: 'other' });
    put('different-owner', { owner: 'other' });
    put('first', {});
    put('next', {});
    db.prepare('INSERT INTO approvals VALUES(?,?,?,?)').run('malformed', 'run', 'owner', '{');
    installApprovalIndexes(db);
    let sql = '';
    const dbView = {
      prepare(query: string) {
        sql = query;
        return db.prepare(query);
      },
    };
    const find = (callId: string) => findPendingRelayApproval(dbView, 'run', 'owner', callId)?.id;
    assert.equal(find('relay-1'), 'first');
    assert.match(
      db
        .prepare('EXPLAIN QUERY PLAN ' + sql)
        .all('run', 'owner', 'relay-1')
        .map((row) => row.detail)
        .join('\n'),
      /SEARCH .*approval_pending_relay.*run_id=\? AND owner=\? AND <expr>=\?/,
    );
    db.exec("UPDATE approvals SET payload=json_set(payload,'$.status','expired') WHERE id='first'");
    assert.equal(find('relay-1'), 'next');
    db.exec("DELETE FROM approvals WHERE id='next'");
    assert.equal(find('relay-1'), undefined);
    assert.equal(find('unknown'), undefined);
  } finally {
    db.close();
  }
});
