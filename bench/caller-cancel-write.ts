import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { AbortableWait } from '../src/core/abortable-wait.js';
import { CALLER_RELAY_PAYLOAD_BYTES } from '../src/engines/caller-relay.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup, token, waitFor } from '../test/helpers.js';
import type { ReadProbeReport } from './caller-cancel-read-probe.js';

const { values } = parseArgs({
  options: {
    calls: { type: 'string', default: '32' },
    'argument-bytes': { type: 'string', default: '0' },
    'read-probe': { type: 'boolean' },
    profile: { type: 'boolean' },
  },
});
const count = Number(values.calls);
const argumentBytes = Number(values['argument-bytes']);
assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 32, 'Expected 1 to 32 calls');
assert.ok(
  Number.isSafeInteger(argumentBytes) &&
    argumentBytes >= 0 &&
    argumentBytes <= CALLER_RELAY_PAYLOAD_BYTES - 64 * 1024 &&
    count * argumentBytes <= 8 * 1024 * 1024,
  'Leave 64 KiB of relay envelope headroom and keep total fixture arguments at or below 8 MiB',
);

function readProbe(url: string) {
  const worker = new Worker(new URL('./caller-cancel-read-probe.js', import.meta.url), {
    workerData: { url, token },
  });
  const ready = Promise.withResolvers<void>();
  const report = Promise.withResolvers<ReadProbeReport>();
  const fail = (error: Error) => {
    ready.reject(error);
    report.reject(error);
  };
  void ready.promise.catch(() => {});
  void report.promise.catch(() => {});
  worker.on('message', (message: 'ready' | ReadProbeReport) => {
    if (message === 'ready') ready.resolve();
    else report.resolve(message);
  });
  worker.on('error', fail);
  worker.on('exit', (code) => fail(new Error(`Read probe exited (${code})`)));
  return { worker, ready: ready.promise, report: report.promise };
}

function summarizeReads(report: ReadProbeReport, start: number, end: number) {
  const samples = report.samples.filter(({ at }) => at >= start && at <= end);
  const successful = samples
    .filter(({ ok }) => ok)
    .map(({ ms }) => ms)
    .sort((a, b) => a - b);
  return {
    count: samples.length,
    failures: samples.length - successful.length,
    missed_starts: report.missedStarts.filter((at) => at >= start && at <= end).length,
    p95_ms: successful[Math.ceil(successful.length * 0.95) - 1] ?? null,
    max_ms: successful.at(-1) ?? null,
  };
}
async function trial(locked: boolean) {
  const s = await setup(undefined, { approvalTimeoutMs: 30_000 });
  const gate = path.join(s.dir, 'disconnect');
  const db = s.store.db;
  const exec = db.exec.bind(db);
  const other = new DatabaseSync(path.join(s.store.root, 'state.sqlite'));
  let probe: ReturnType<typeof readProbe> | undefined;
  const stateCalls: { at: number; ms: number }[] = [];
  const expiryWrites: number[] = [],
    stepWrites: number[] = [],
    combinedWrites: number[] = [];
  let touched = false,
    stepTouched = false,
    rows = 0,
    commits = 0,
    writtenBytes = 0,
    largestBatchBytes = 0,
    signals = 0,
    firstSignalAt: number | undefined,
    firstExpiryAt: number | undefined,
    writeStart: number | undefined;
  const originalRead = s.store.runState.bind(s.store);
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
        if (event.type === 'client_tool' && event.data.abandoned === true) {
          firstSignalAt ??= performance.now();
          signals += Array.isArray(event.data.relay_call_ids)
            ? event.data.relay_call_ids.length
            : 1;
        }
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
    if (values['read-probe']) {
      if (values.profile)
        s.store.runState = (...args) => {
          const at = performance.now();
          try {
            return originalRead(...args);
          } finally {
            stateCalls.push({ at, ms: performance.now() - at });
          }
        };
      const base = await s.listen();
      assert.equal(new URL(base).hostname, '127.0.0.1');
      probe = readProbe(`${base}/v1/runs/${run}/state`);
      await new AbortableWait(probe.ready).wait(AbortSignal.timeout(10_000));
    }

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
    if (values.profile) {
      db.function('measure_step', () => {
        stepTouched = true;
        return 1;
      });
      db.exec(`CREATE TEMP TRIGGER measure_step AFTER INSERT ON events
        WHEN NEW.type='tool.failed' AND json_extract(NEW.payload,'$.code')='client_tool_abandoned'
        BEGIN SELECT measure_step(); END`);
    }
    db.exec = (sql) => {
      exec(sql);
      if (values.profile && sql === 'BEGIN IMMEDIATE') writeStart = performance.now();
      if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        const end = performance.now();
        if (sql === 'COMMIT' && touched) {
          commits++;
          largestBatchBytes = Math.max(largestBatchBytes, writtenBytes);
          firstExpiryAt ??= end;
          if (writeStart !== undefined)
            (stepTouched ? combinedWrites : expiryWrites).push(end - writeStart);
        }
        if (sql === 'COMMIT' && !touched && stepTouched && writeStart !== undefined)
          stepWrites.push(end - writeStart);
        writtenBytes = 0;
        touched = false;
        stepTouched = false;
        writeStart = undefined;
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
    let readStart = Date.now();
    await writeFile(gate, '');
    if (locked) {
      await waitFor(() => signals === count);
      assert.equal((await s.request('GET', '/health')).statusCode, 200);
      assert.equal(rows, 0);
      start = performance.now();
      readStart = Date.now();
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
    const end = performance.now();
    const measured = end - start;
    const readEnd = Date.now();
    probe?.worker.postMessage('stop');
    const durations = (samples: number[]) => ({
      count: samples.length,
      total_ms: samples.reduce((a, b) => a + b, 0),
      max_ms: Math.max(0, ...samples),
    });
    return {
      measured_ms: measured,
      abandonment_commits: commits,
      largest_batch_bytes: largestBatchBytes,
      ...(values.profile
        ? {
            phases: {
              first_signal_ms: firstSignalAt === undefined ? null : firstSignalAt - start,
              first_expiry_ms: firstExpiryAt === undefined ? null : firstExpiryAt - start,
              expiry_transactions: durations(expiryWrites),
              step_failure_transactions: durations(stepWrites),
              combined_transactions: durations(combinedWrites),
              state_reads_on_gateway: durations(
                stateCalls.filter(({ at }) => at >= start && at <= end).map(({ ms }) => ms),
              ),
            },
          }
        : {}),
      ...(probe
        ? {
            reads: summarizeReads(
              await new AbortableWait(probe.report).wait(AbortSignal.timeout(10_000)),
              readStart,
              readEnd,
            ),
          }
        : {}),
    };
  } finally {
    db.exec = exec;
    s.store.runState = originalRead;
    await probe?.worker.terminate();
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
