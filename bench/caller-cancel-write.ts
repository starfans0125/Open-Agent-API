import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup, token, waitFor } from '../test/helpers.js';

const count = 32;
const { values } = parseArgs({ options: { 'argument-bytes': { type: 'string', default: '0' } } });
const argumentBytes = Number(values['argument-bytes']);
assert.ok(Number.isSafeInteger(argumentBytes) && argumentBytes >= 0 && argumentBytes <= 256 * 1024);
async function trial(locked: boolean) {
  const s = await setup(undefined, { approvalTimeoutMs: 30_000 });
  const gate = path.join(s.dir, 'disconnect');
  const db = s.store.db;
  const exec = db.exec.bind(db);
  const other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  let touched = false,
    rows = 0,
    commits = 0,
    writtenBytes = 0,
    largestBatchBytes = 0,
    signals = 0;
  try {
    s.runtime.config.adapters.bench = {
      transport: 'acp',
      command: process.execPath,
      args: [path.resolve('test/fixtures/acp-caller-agent.mjs')],
      enabled: true,
    };
    const execute = s.runtime.execute.bind(s.runtime);
    s.runtime.execute = (work, signal, emit) =>
      execute(work, signal, (event) => {
        if (event.type === 'client_tool' && event.data.abandoned === true)
          signals += Array.isArray(event.data.relay_call_ids)
            ? event.data.relay_call_ids.length
            : 1;
        return emit(event);
      });
    s.store.publish(
      'owner',
      makeBundle(
        agent({
          id: 'agent/cancel-bench',
          engine: 'adapter/bench',
          model: 'default',
          instructions: '',
        }),
      ),
    );
    const response = await s.request(
      'POST',
      '/v1/compat/chat/completions',
      {
        model: 'agent/cancel-bench',
        tools: [{ type: 'function', function: { name: 'echo', parameters: { type: 'object' } } }],
        messages: [
          {
            role: 'user',
            content: `SCRIPT:${JSON.stringify({
              groups: [
                Array.from({ length: count }, (_, i) => ({
                  name: 'echo',
                  arguments: { i },
                  ...(argumentBytes ? { argumentBytes } : {}),
                })),
              ],
              disconnectWhenFile: gate,
              holdMs: 1000,
            })}`,
          },
        ],
      },
      token,
      { 'x-oaa-client-tools': 'bridge' },
    );
    assert.equal(response.statusCode, 200, response.body);
    const run = String(response.headers['x-run-id']);
    await waitFor(() => s.store.approvals(run).length === count);

    db.function('measure_abandonment', (bytes) => {
      rows++;
      touched = true;
      writtenBytes += Number(bytes);
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER measure_abandonment AFTER UPDATE ON approvals
      WHEN json_extract(NEW.payload,'$.response.abandoned')=1
        AND json_extract(OLD.payload,'$.status')='pending'
      BEGIN SELECT measure_abandonment(length(CAST(OLD.payload AS BLOB))); END`);
    db.exec = (sql) => {
      exec(sql);
      if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        if (sql === 'COMMIT' && touched) {
          commits++;
          largestBatchBytes = Math.max(largestBatchBytes, writtenBytes);
        }
        writtenBytes = 0;
        touched = false;
      }
    };
    const finished = Promise.withResolvers<void>();
    let failed = 0;
    s.store.events.on(run, (event) => {
      if (
        event.type === 'tool.failed' &&
        event.data.code === 'client_tool_abandoned' &&
        ++failed === count
      )
        finished.resolve();
    });
    if (locked) other.exec('BEGIN IMMEDIATE');
    let start = performance.now();
    await writeFile(gate, '');
    if (locked) {
      await waitFor(() => signals === count);
      assert.equal((await s.request('GET', '/health')).statusCode, 200);
      assert.equal(rows, 0);
      start = performance.now();
      other.exec('ROLLBACK');
    }
    await Promise.race([
      finished.promise,
      new Promise<never>((_, reject) => {
        const expiry = setTimeout(() => reject(new Error('Abandonments did not finish')), 10_000);
        void finished.promise.then(() => clearTimeout(expiry));
      }),
    ]);
    assert.equal(rows, count);
    assert.equal(failed, count);
    return {
      measured_ms: performance.now() - start,
      abandonment_commits: commits,
      largest_batch_bytes: largestBatchBytes,
    };
  } finally {
    db.exec = exec;
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    await s.cleanup();
  }
}

for (const locked of [false, true]) {
  const samples = [];
  for (let i = 0; i < 3; i++) samples.push(await trial(locked));
  console.log(
    JSON.stringify({
      tool_calls: count,
      argument_bytes: argumentBytes,
      held_writer: locked,
      samples,
    }),
  );
}
