import { randomUUID } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { RunStatus } from '../core/contracts.js';
import { Fault, RetryLaterFault } from '../core/util.js';
import type { UsagePublication } from '../kernel/types.js';
import { isWriteContended } from '../store/checkpoint.js';
import { runSqliteWrite } from '../store/sqlite-write.js';
import type { Store } from '../store/store.js';
import { withoutSqliteBusyWait } from '../store/write-lock.js';
import { keySettlementsForKey } from './key-settlement-candidates.js';
import type { KeyUsage, KeyUsageView } from './key-usage.js';

const PAGE = 16;
const MAX_RESETS = 16;
export type StageQuota = () => () => void;
type Ticket = {
  prior: string | null;
  receipt: string;
  publish: () => void;
  usage: UsagePublication;
};
type Reset = { owner: string; key: string; ticket?: Ticket };

const busy = () =>
  new RetryLaterFault(
    'key_quota_busy',
    'The API key quota is busy. Retry after the current operation finishes.',
    503,
    1,
  );
const stopping = () => new Fault('shutting_down', 'Gateway is shutting down.', 503);
const unconfirmed = () =>
  new Fault(
    'effect_outcome_unknown',
    'The quota reset could not be confirmed. Check the key quota and usage before retrying.',
    409,
    true,
  );

export class KeyQuotaResets {
  private readonly active = new Map<string, Reset>();
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly usage: KeyUsage,
    private readonly assertSettled: (owner: string, key: string) => void,
    private readonly settle: (
      owner: string,
      key: string,
      run: string,
      total: number,
      status: RunStatus,
    ) => void,
    private readonly wakeReadback: () => void,
  ) {}

  assertIdle(key?: string): void {
    const reset = key === undefined ? undefined : this.active.get(key);
    if (reset) throw reset.ticket ? unconfirmed() : busy();
  }

  async reset(owner: string, key: string, prepare: () => StageQuota): Promise<KeyUsageView> {
    if (this.stopped) throw stopping();
    let stage = prepare();
    this.assertIdle(key);
    if (this.active.size >= MAX_RESETS) throw busy();
    const reset: Reset = { owner, key };
    this.active.set(key, reset);
    try {
      while (!this.slice(reset, stage)) {
        await yieldTurn();
        if (this.stopped) throw stopping();
        stage = prepare();
      }
      return this.usage.keyUsage(key);
    } catch (error) {
      if (!reset.ticket && isWriteContended(error)) throw busy();
      throw error;
    } finally {
      if (!reset.ticket) this.active.delete(key);
    }
  }

  private slice(reset: Reset, stage: StageQuota): boolean {
    const { db } = this.store;
    if (db.isTransaction) throw busy();
    return withoutSqliteBusyWait(db, () => {
      this.assertSettled(reset.owner, reset.key);
      const end = performance.now() + 4;
      const rows = keySettlementsForKey(this.store, reset.owner, reset.key, PAGE);
      if (!rows.length) return this.commit(reset, stage);
      for (const row of rows) {
        this.settle(
          reset.owner,
          reset.key,
          String(row.run_id),
          Number(row.total_tokens),
          row.status as RunStatus,
        );
        if (performance.now() >= end) break;
      }
      return false;
    });
  }

  private readReceipt({ owner, key }: Reset): string | null {
    const row = this.store
      .prepare('SELECT owner,receipt FROM api_key_quota_resets WHERE key_id=?')
      .get(key);
    if (!row) return null;
    if (row.owner !== owner || typeof row.receipt !== 'string')
      throw new Fault(
        'persistence_failed',
        'The quota reset receipt does not match the API key owner.',
        500,
      );
    return row.receipt;
  }

  private inspect(reset: Reset, ticket: Ticket): 'committed' | 'absent' | 'unknown' {
    try {
      if (!this.store.db.isTransaction) {
        const receipt = this.readReceipt(reset);
        if (receipt === ticket.receipt) return 'committed';
        if (receipt === ticket.prior) return 'absent';
      }
    } catch {
      // An unreadable receipt cannot prove a reset or a rollback.
    }
    return 'unknown';
  }

  private commit(reset: Reset, stage: StageQuota): boolean {
    const { db } = this.store;
    let ticket: Ticket | undefined;
    try {
      db.exec('BEGIN IMMEDIATE');
      // Empty check and counter reset share a writer transaction. New terminal rows
      // cannot enter between this check and the committed cutoff.
      if (keySettlementsForKey(this.store, reset.owner, reset.key, 1).length) {
        db.exec('ROLLBACK');
        return false;
      }
      const prior = this.readReceipt(reset);
      const receipt = randomUUID();
      const usage = this.usage.stageReset(reset.key, reset.owner, receipt);
      let publishQuota: (() => void) | undefined;
      ticket = { prior, receipt, publish: () => publishQuota?.(), usage };
      publishQuota = stage();
      const changed = runSqliteWrite(
        this.store.prepare(`INSERT INTO api_key_quota_resets VALUES(?,?,?)
        ON CONFLICT(key_id) DO UPDATE SET receipt=excluded.receipt WHERE owner=excluded.owner`),
        reset.key,
        reset.owner,
        receipt,
      );
      if (Number(changed.changes) !== 1)
        throw new Fault('persistence_failed', 'The quota reset receipt was not recorded.', 500);
      db.exec('COMMIT');
      if (db.isTransaction) throw unconfirmed();
    } catch (error) {
      if (db.isTransaction) {
        let rolledBack = false;
        try {
          db.exec('ROLLBACK');
          rolledBack = !db.isTransaction;
        } catch {
          // A failed rollback does not prove what SQLite kept.
        }
        if (rolledBack) {
          ticket?.usage.discard();
          throw error;
        }
      }
      if (!ticket) throw error;
      const result = this.inspect(reset, ticket);
      if (result === 'absent') {
        ticket.usage.discard();
        throw error;
      }
      if (result === 'unknown') {
        reset.ticket = ticket;
        this.wakeReadback();
        throw unconfirmed();
      }
    }
    ticket!.usage();
    ticket!.publish();
    return true;
  }

  get waitingReadbacks(): number {
    let count = 0;
    for (const reset of this.active.values()) if (reset.ticket) count++;
    return count;
  }

  recoverOne(): void {
    for (const reset of this.active.values()) {
      const { ticket } = reset;
      if (!ticket) continue;
      const result = this.inspect(reset, ticket);
      if (result === 'unknown') {
        this.active.delete(reset.key);
        this.active.set(reset.key, reset);
      } else {
        if (result === 'committed') {
          ticket.usage();
          ticket.publish();
        } else ticket.usage.discard();
        this.active.delete(reset.key);
      }
      return;
    }
  }

  stop(): void {
    this.stopped = true;
  }
}
