// Only the opted-in fixture worker is instrumented. It still executes the real gateway's
// indexed SQLite query; the native gate is a second disposable database, not a user file.
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, workerData } from 'node:worker_threads';
import type { WorkerOptions } from 'node:worker_threads';
import type { ReadCommand, ReadMessage } from '../../src/store/upload-read-worker.js';
import { transferablePrefix } from '../../src/store/upload-usage-page.js';

export type ReaderScenario = 'progress' | 'blocked' | 'ceiling' | 'exit' | 'steady';
type Probe = { origin: string; gate: string; state: SharedArrayBuffer; scenario: ReaderScenario };
const rows = 0,
  entered = 1,
  left = 2,
  sleepSlot = 3;

/** Observe the first paced request. A late frame from a cancelled/retired read or an
 * unrelated subscriber must not overwrite the evidence used for the first local page. */
export class PrefixWitness {
  private source?: object;
  private id?: string;
  private cancelled = false;
  private retired = false;
  exited = false;
  reports = 0;
  checkpoint = 0;
  order: string | null = null;
  released = 0;
  post(source: object, command: ReadCommand) {
    if ('cancel' in command) {
      if (this.source === source && this.id === command.cancel) this.cancelled = true;
    } else if (!this.source && command.owner === 'owner') {
      this.source = source;
      this.id = command.id;
    }
  }
  retire(source: object) {
    if (this.source === source && this.cancelled) this.retired = true;
  }
  exit(source: object) {
    if (this.source === source) this.exited = true;
  }
  frame(source: object, m: ReadMessage) {
    if (this.source !== source || !this.id || m.id !== this.id || this.retired || this.exited)
      return;
    if (m.kind === 'progress' && !this.cancelled) {
      this.reports++;
      if (transferablePrefix(m.prefix) && m.rows === m.prefix.rows && m.rows > this.checkpoint) {
        this.checkpoint = m.rows;
        this.order = m.prefix.next.from;
      }
    } else if (m.kind === 'released' && this.cancelled) {
      this.released =
        transferablePrefix(m.prefix) && m.prefix.rows >= this.checkpoint
          ? m.prefix.rows
          : this.checkpoint;
      this.retired = true;
    }
  }
}
export function observeReader(gate: string, scenario: ReaderScenario, workerUrl?: string) {
  const shared = new SharedArrayBuffer(16),
    state = new Int32Array(shared);
  const builtin = createRequire(import.meta.url)(
    'node:worker_threads',
  ) as typeof import('node:worker_threads');
  const original = builtin.Worker;
  let opened = 0,
    exited = 0,
    terminationAt: number | undefined;
  const witness = new PrefixWitness();
  class Observed extends original {
    private watched = false;
    constructor(file: string | URL, options?: WorkerOptions) {
      const watching = options?.workerData?.role === 'oaa.upload-usage' && file instanceof URL;
      super(
        watching ? new URL(import.meta.url) : file,
        watching
          ? {
              ...options,
              workerData: {
                ...options!.workerData,
                probe: {
                  origin: workerUrl ?? file.href,
                  gate,
                  scenario,
                  state: shared,
                } satisfies Probe,
              },
            }
          : options,
      );
      if (watching) {
        this.watched = true;
        opened++;
        this.on('message', (m) => {
          const before = witness.reports;
          witness.frame(this, m);
          if (scenario === 'exit' && !before && witness.reports === 1)
            setImmediate(() => void this.terminate());
        });
        this.once('exit', () => {
          exited++;
          witness.exit(this);
        });
      }
    }
    override postMessage(...args: Parameters<typeof original.prototype.postMessage>) {
      super.postMessage(...args);
      if (this.watched) witness.post(this, args[0]);
    }
    override terminate() {
      witness.retire(this);
      terminationAt ??= performance.now();
      return super.terminate();
    }
  }
  builtin.Worker = Observed;
  syncBuiltinESMExports();
  return {
    rows: () => Atomics.load(state, rows),
    inNative: () => Atomics.load(state, entered) > Atomics.load(state, left) && exited < opened,
    entries: () => Atomics.load(state, entered),
    exited: () => exited,
    opened: () => opened,
    terminationAt: () => terminationAt,
    reports: () => witness.reports,
    checkpointRows: () => witness.checkpoint,
    checkpointOrder: () => witness.order,
    releasedRows: () => witness.released,
    primaryExited: () => witness.exited,
    restore: () => {
      builtin.Worker = original;
      syncBuiltinESMExports();
    },
  };
}

if (!isMainThread && workerData?.probe && workerData?.role === 'oaa.upload-usage') {
  const p: Probe = workerData.probe,
    state = new Int32Array(p.state);
  const prepare = DatabaseSync.prototype.prepare,
    seen = new Set<bigint>(),
    installed = new WeakSet<DatabaseSync>();
  const source =
    /FROM main\.files INDEXED BY file_(?:upload_facts|owner_subject) WHERE owner=:owner AND subject=:subject/g;
  let firstVisit: number | undefined;
  DatabaseSync.prototype.prepare = function (sql: string) {
    if (!sql.includes('FROM main.files INDEXED BY file_')) return prepare.call(this, sql);
    if (!installed.has(this)) {
      this.function('oaa_probe_visit', { useBigIntArguments: true }, (owner, row) => {
        if (owner !== 'owner' || typeof row !== 'bigint' || seen.has(row)) return 1;
        seen.add(row);
        const n = Atomics.add(state, rows, 1) + 1;
        firstVisit ??= performance.now();
        if (
          (p.scenario === 'progress' ||
            p.scenario === 'ceiling' ||
            p.scenario === 'exit' ||
            (p.scenario === 'blocked' && n <= 1024)) &&
          n % 64 === 0
        ) {
          // Pace actual visited rows on one monotonic timeline. A late OS wake-up
          // must not turn the slow-progress fixture into the absolute-deadline case.
          // The ceiling scenario must not catch up after a long deschedule and suddenly
          // enlarge a native page beyond the cancellation window.
          const remaining =
            p.scenario === 'ceiling' ? 80 : firstVisit + (n / 64) * 24 - performance.now();
          if (remaining > 0) Atomics.wait(state, sleepSlot, 0, remaining);
        }
        if (p.scenario === 'blocked' && n === 2048) {
          const gate = new DatabaseSync(p.gate, { readOnly: true });
          try {
            gate.exec('PRAGMA busy_timeout=30000');
            Atomics.add(state, entered, 1);
            gate.prepare('SELECT n FROM pace').get();
          } finally {
            gate.close();
            Atomics.add(state, left, 1);
          }
        }
        return 1;
      });
      installed.add(this);
    }
    return prepare.call(this, sql.replaceAll(source, '$& AND oaa_probe_visit(:owner,rowid)=1'));
  };
  await import(p.origin);
}
