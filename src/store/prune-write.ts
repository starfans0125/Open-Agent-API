import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { Fault } from '../core/util.js';
import { isWriteUnavailable } from './checkpoint.js';
import type { PruneProfile } from './prune-profile.js';
import { tryBeginWrite } from './write-lock.js';
import { runSqliteWrite } from './sqlite-write.js';

/** Retry only BEGIN, never a mutation. Restore the shared connection policy before yielding. */
export async function pruneWrite<T extends { ids: readonly string[] } | undefined>(
  db: DatabaseSync,
  live: boolean,
  profile: PruneProfile | undefined,
  mutate: () => T,
  committed?: (value: T, heldMs: number) => void,
) {
  const started = performance.now();
  const budget = live ? Number(db.prepare('PRAGMA busy_timeout').get()!.timeout) : 0;
  let retryMs = 10;
  try {
    for (;;) {
      try {
        if (live) tryBeginWrite(db, budget);
        else db.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        const left = budget - (performance.now() - started);
        if (!live || !isBusy(error) || left <= 0 || db.isTransaction) throw error;
        if (profile) profile.lockRetries++;
        await delay(Math.min(retryMs, left));
        retryMs = Math.min(50, retryMs * 2);
      }
    }
  } finally {
    profile?.add('begin', started);
  }
  const held = performance.now();
  let value: T;
  try {
    value = mutate();
    // Keep one receipt in the same SQLite transaction as the deletes. A missing target row
    // or differently numbered receipt cannot prove which batch committed.
    const receipt = value?.ids.length ? randomUUID() : undefined;
    if (receipt) {
      const receiptChanges = Number(
        runSqliteWrite(
          db.prepare(
            'INSERT INTO retention_batch_receipt(slot,receipt) VALUES(1,?) ' +
              'ON CONFLICT(slot) DO UPDATE SET receipt=excluded.receipt',
          ),
          receipt,
        ).changes,
      );
      if (receiptChanges !== 1)
        throw new Fault('persistence_failed', 'The maintenance receipt could not be written.', 500);
    }
    const phase = performance.now();
    try {
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction || !receipt) throw error;
      if (!isWriteUnavailable(error) || !hasReceipt(db, receipt)) throw unconfirmed();
    } finally {
      profile?.add('commit', phase);
    }
    if (db.isTransaction)
      throw new Fault('persistence_failed', 'The maintenance transaction is still open.', 500);
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        throw unconfirmed();
      }
      if (db.isTransaction) throw unconfirmed();
    }
    throw error;
  }
  committed?.(value, performance.now() - held);
  return value;
}

function hasReceipt(db: DatabaseSync, expected: string): boolean {
  try {
    return (
      db.prepare('SELECT receipt FROM retention_batch_receipt WHERE slot=1').get()?.receipt ===
      expected
    );
  } catch {
    return false;
  }
}

function unconfirmed() {
  return new Fault(
    'effect_outcome_unknown',
    'The maintenance batch could not be confirmed. Check the stored state before pruning again.',
    409,
    true,
  );
}

function isBusy(error: unknown) {
  return (
    error instanceof Error &&
    'errcode' in error &&
    typeof error.errcode === 'number' &&
    (error.errcode & 255) === 5
  );
}
