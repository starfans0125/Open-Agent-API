import { isWriteContended } from '../store/checkpoint.js';
import type { Store } from '../store/store.js';
import { withoutSqliteBusyWait } from '../store/write-lock.js';
import {
  hasKeySettlements,
  keySettlementCeiling,
  keySettlements,
} from './key-settlement-candidates.js';

const PAGE = 64;
const READBACKS_PER_TURN = 16;
const RETRY_MS = 5000;
const FIRST_WRITER_RETRY_MS = 25;

type Readbacks = { size: () => number; next: () => void };
type JournalPass = { after: string | null; ceiling: string; skipped: boolean };

/** Schedule recovery attempts only. The writer still owns all commit proofs and publications. */
export class KeySettlementRecovery {
  private timer?: NodeJS.Timeout;
  private wakeAt = Infinity;
  private stopped = false;
  private warned = false;
  private writerDelay = FIRST_WRITER_RETRY_MS;
  private journal?: JournalPass;
  private journalAt = 0;
  private readbackLeft?: number[];
  private readbackIndex = 0;
  private readbacksAt = 0;

  constructor(
    private readonly store: Store,
    private readonly readbacks: readonly Readbacks[],
    private readonly settle: (row: ReturnType<typeof keySettlements>[number]) => void,
  ) {}

  request(): void {
    if (this.stopped) return;
    this.warn();
    this.schedule(performance.now() + RETRY_MS);
  }

  recover(): void {
    this.tick(true);
  }

  private tick(force: boolean): void {
    if (this.stopped) return;
    this.clearTimer();
    if (this.store.db.isTransaction) {
      this.schedule(this.deferWriter());
      return;
    }
    try {
      const slice = withoutSqliteBusyWait(this.store.db, () => {
        const start = performance.now();
        const reads = this.readbackSlice(start + 2, force);
        const writes = this.journalSlice(start + 4, force);
        return Math.min(reads, writes);
      });
      // A commit can register a new readback after the readback phase, while also
      // deleting the final journal row. Keep the wake requested by that settlement.
      const next = Math.min(slice, this.wakeAt);
      if (next === Infinity) {
        this.clearTimer();
        this.warned = false;
        this.journalAt = 0;
        this.writerDelay = FIRST_WRITER_RETRY_MS;
      } else this.schedule(next);
    } catch (error) {
      if (isWriteContended(error)) this.schedule(this.deferWriter());
      else this.request();
    }
  }

  private readbackSlice(until: number, force: boolean): number {
    if (!this.readbackLeft) {
      const counts = this.readbacks.map((queue) => queue.size());
      if (!counts.some(Boolean)) return Infinity;
      if (!force && performance.now() < this.readbacksAt) return this.readbacksAt;
      this.readbackLeft = counts;
    }
    const left = this.readbackLeft;
    for (let n = 0; n < READBACKS_PER_TURN && (n === 0 || performance.now() < until); n++) {
      if (this.store.db.isTransaction || !this.readOne(left)) break;
    }
    if (left.some(Boolean)) return performance.now();
    this.readbackLeft = undefined;
    if (!this.readbacks.some((queue) => queue.size())) {
      this.readbacksAt = 0;
      return Infinity;
    }
    // A draining journal is not a reason to poll the same unknown receipts every turn.
    this.warn();
    return (this.readbacksAt = performance.now() + RETRY_MS);
  }

  private readOne(left: number[]): boolean {
    for (let i = 0; i < this.readbacks.length; i++) {
      const index = this.readbackIndex;
      this.readbackIndex = (index + 1) % this.readbacks.length;
      const queue = this.readbacks[index]!;
      if (left[index]! > 0 && queue.size()) {
        left[index] = left[index]! - 1;
        queue.next();
        return true;
      }
      left[index] = 0;
    }
    return false;
  }

  private journalSlice(until: number, force: boolean): number {
    if (!force && performance.now() < this.journalAt) return this.journalAt;
    if (this.store.db.isTransaction) return this.deferWriter();
    if (!this.journal) {
      if (!hasKeySettlements(this.store)) return Infinity;
      const ceiling = keySettlementCeiling(this.store);
      if (ceiling === null) return Infinity;
      this.journal = { after: null, ceiling, skipped: false };
    }
    const pass = this.journal;
    const rows = keySettlements(this.store, pass.after, PAGE, pass.ceiling);
    let scanned = 0;
    for (const row of rows) {
      try {
        this.settle(row);
      } catch (error) {
        // Do not skip an earlier charge on transient database-wide contention.
        if (this.store.db.isTransaction || isWriteContended(error)) return this.deferWriter();
        pass.skipped = true;
      }
      pass.after = String(row.recovery_ordinal);
      scanned++;
      this.writerDelay = FIRST_WRITER_RETRY_MS;
      this.journalAt = 0;
      if (performance.now() >= until) break;
    }
    if (scanned < rows.length || rows.length === PAGE) return performance.now();

    this.journal = undefined;
    this.writerDelay = FIRST_WRITER_RETRY_MS;
    // A fixed ceiling lets us revisit a row that became terminal behind the cursor,
    // even if new admissions keep extending the journal.
    if (!hasKeySettlements(this.store)) return Infinity;
    const retry = pass.skipped || pass.after === null;
    if (retry) this.warn();
    return (this.journalAt = performance.now() + (retry ? RETRY_MS : 0));
  }

  private deferWriter(): number {
    this.journalAt = performance.now() + this.writerDelay;
    this.writerDelay = Math.min(1000, this.writerDelay * 2);
    return this.journalAt;
  }

  private warn() {
    if (this.warned) return;
    this.warned = true;
    process.emitWarning(
      'Run accounting could not be confirmed; pending writes will be checked again.',
      'OAASettlement',
    );
  }

  private schedule(at: number): void {
    if (this.stopped || this.wakeAt <= at) return;
    clearTimeout(this.timer);
    this.wakeAt = at;
    this.timer = setTimeout(
      () => this.tick(false),
      Math.max(0, Math.ceil(at - performance.now())),
    ).unref();
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wakeAt = Infinity;
  }

  close(): void {
    this.stopped = true;
    this.clearTimer();
  }
}
