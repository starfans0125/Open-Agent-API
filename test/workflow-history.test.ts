import assert from 'node:assert/strict';
import test from 'node:test';
import { setup, principal } from './helpers.js';
import { TaskWorkflows } from '../src/store/task-workflows.js';

test('workflow history applies caller scope before its 200-row window', async () => {
  const s = await setup();
  try {
    const key = (
      await s.request('POST', '/v1/keys', {
        name: 'history',
        agents: ['agent/test'],
        scopes: ['read', 'invoke'],
      })
    ).json();
    const records = new TaskWorkflows(s.store);
    const seed = (subject: string, createdAt: number) => {
      const definition = { id: 'sample', name: 'Sample', graph: { steps: [] } };
      const run = records.create({
        owner: 'owner',
        subject,
        definition,
        authority: principal,
        fileIds: [],
        input: {},
        revision: '1',
      });
      records.save({ ...run, status: 'completed', createdAt });
      s.store
        .prepare('UPDATE workflow_executions SET created_at=? WHERE id=?')
        .run(createdAt, run.id);
      return run.id;
    };
    const own = seed(key.id, 1);
    for (let i = 0; i < 200; i++) seed('other', 2);
    const history = await s.request('GET', '/v1/workflow-runs', undefined, key.token);
    assert.equal(history.statusCode, 200, history.body);
    assert.deepEqual(
      history.json().data.map((row: { id: string }) => row.id),
      [own],
    );
    assert.equal((await s.request('GET', '/v1/workflow-runs')).json().data.length, 200);
  } finally {
    await s.cleanup();
  }
});
