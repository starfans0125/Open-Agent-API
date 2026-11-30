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
    const scheduled = () => records.schedules().map((r) => r.definition.id);
    assert.deepEqual(scheduled(), ['cron', 'interval']);
    assert.match(
      db
        .prepare('EXPLAIN QUERY PLAN ' + query)
        .all()
        .map((r) => r.detail)
        .join(' '),
      /USING INDEX workflow_schedules/,
    );
    records.archive('owner', 'interval', interval.revision, true, interval.definition);
    records.put(
      'owner',
      { ...manual.definition, trigger: { kind: 'cron' } },
      principal,
      manual.revision,
    );
    assert.deepEqual(scheduled(), ['cron', 'manual']);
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
