import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { TaskWorkflows } from '../src/store/task-workflows.js';
import { principal } from './helpers.js';

test('scheduled workflow lookup follows enabled definitions as they are edited and archived', () => {
  const db = new DatabaseSync(':memory:');
  try {
    let query = '';
    const records = new TaskWorkflows<{ id: string; enabled: boolean; trigger: { kind: string } }>({
      db,
      prepare(sql) {
        query = sql;
        return db.prepare(sql);
      },
    });
    const put = (id: string, kind: string, enabled: boolean) =>
      records.put('owner', { id, enabled, trigger: { kind } }, principal, 'new');
    const interval = put('interval', 'interval', true);
    put('cron', 'cron', true);
    put('off', 'cron', false);
    put('other', 'event', true);
    const manual = put('manual', 'manual', true);
    const scheduled = () => [...records.schedules()].map((r) => r.id);
    assert.deepEqual(scheduled(), ['cron', 'interval']);
    assert.match(
      db
        .prepare('EXPLAIN QUERY PLAN ' + query)
        .all()
        .map((r) => r.detail)
        .join(' '),
      /USING (?:COVERING )?INDEX workflow_schedule_clock/,
    );
    records.archive('owner', 'interval', interval.revision, true, interval.definition);
    records.put(
      'owner',
      { ...manual.definition, trigger: { kind: 'cron' } },
      principal,
      manual.revision,
    );
    assert.deepEqual(scheduled(), ['cron', 'manual']);
    for (let i = 0; i < 130; i++) put('timer-' + i, 'interval', true);
    const ids = scheduled();
    assert.equal(ids.length, 132);
    assert.deepEqual(ids, [...new Set(ids)].sort());
    assert.match(query, /\(owner,id\)>\(\?,\?\)/);
  } finally {
    db.close();
  }
});

test('a scheduled slot remains available after overlap and keeps its receipt after completion', () => {
  const db = new DatabaseSync(':memory:');
  try {
    let query = '';
    const records = new TaskWorkflows({
      db,
      prepare(sql) {
        query = sql;
        return db.prepare(sql);
      },
    });
    const rec = records.put('owner', { id: 'report' }, principal, 'new');
    const input = {
      owner: 'owner',
      subject: 'caller',
      definition: rec.definition,
      revision: rec.revision,
      authority: principal,
      input: {},
      fileIds: [],
    };
    const first = records.admitTrigger(input, 'slot-one', true)!;
    assert.ok(records.hasActiveWorkflow('owner', 'report'));
    assert.match(
      db
        .prepare('EXPLAIN QUERY PLAN ' + query)
        .all('owner', 'report')
        .map((r) => r.detail)
        .join(' '),
      /workflow_active_definition/,
    );
    assert.equal(records.admitTrigger(input, 'slot-two', true), undefined);
    assert.equal(records.hasReceipt('owner', 'report', 'slot-two'), false);
    records.save({ ...first, status: 'completed' });
    assert.equal(records.admitTrigger(input, 'slot-one', true), undefined);
    assert.ok(records.admitTrigger(input, 'slot-two', true));
    assert.equal(records.executions('owner').length, 2);
  } finally {
    db.close();
  }
});

test('recovery selects only available slots, prioritizes cancellations, and skips busy IDs past the old window', () => {
  const db = new DatabaseSync(':memory:');
  try {
    let query = '';
    const records = new TaskWorkflows({
      db,
      prepare(sql) {
        query = sql;
        return db.prepare(sql);
      },
    });
    const insert = db.prepare('INSERT INTO workflow_executions VALUES(?,?,?,?,?,?)');
    const busy = new Set<string>();
    for (let i = 0; i < 201; i++) {
      const id = 'busy' + i;
      busy.add(id);
      insert.run(id, 'tenant' + i, 'subject', 'running', '{}', i);
    }
    insert.run('queued', 'tenant', 'subject', 'queued', '{}', 300);
    insert.run('cancel', 'tenant', 'subject', 'cancelling', '{}', 400);
    insert.run('done', 'tenant', 'subject', 'completed', '{}', 0);
    const select = (limit: number) =>
      records.dispatchCandidates(limit, (id) => busy.has(id)).map((r) => r.id);
    assert.deepEqual(select(1), ['cancel']);
    assert.deepEqual(select(2), ['cancel', 'queued']);
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + query)
      .all()
      .map((r) => r.detail)
      .join(' ');
    assert.match(plan, /workflow_dispatch_order/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
    query = '';
    assert.deepEqual(select(0), []);
    assert.equal(query, '');
  } finally {
    db.close();
  }
});

test('webhook lookup reads only token digests for the requested workflow across owners', () => {
  const db = new DatabaseSync(':memory:');
  try {
    let query = '';
    const records = new TaskWorkflows<{
      id: string;
      enabled: boolean;
      trigger: { kind: string; secretHash: string };
    }>({
      db,
      prepare(sql) {
        query = sql;
        return db.prepare(sql);
      },
    });
    const put = (owner: string, id: string, kind: string) =>
      records.put(
        owner,
        { id, trigger: { kind, secretHash: owner }, enabled: false },
        { ...principal, owner },
        'new',
      );
    put('alice', 'shared', 'webhook');
    put('bob', 'shared', 'webhook');
    put('carol', 'shared', 'manual');
    put('alice', 'other', 'webhook');
    const result = [...records.webhookCandidates('shared')];
    assert.deepEqual(result.map((r) => r.owner).sort(), ['alice', 'bob']);
    assert.ok(result.every((r) => r.digest === r.owner && !('definition' in r)));
    assert.match(
      db
        .prepare('EXPLAIN QUERY PLAN ' + query)
        .all('shared')
        .map((r) => r.detail)
        .join(' '),
      /SEARCH .*workflow_webhook_lookup/,
    );
  } finally {
    db.close();
  }
});
