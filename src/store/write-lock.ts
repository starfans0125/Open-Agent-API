import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isWriteContended } from './checkpoint.js';

export type RunWriteMode = 'try' | 'defer';
/** Raised only before BEGIN succeeds: no part of a run or its quota reservation was written. */
export class RunWriteDeferred extends Error {
  constructor(
    readonly timeoutMs: number,
    readonly fileIds: readonly string[],
  ) {
    super('Run admission is waiting for the database writer.');
  }
}
export function beginRunWrite(
  store: { db: DatabaseSync; prepare(sql: string): StatementSync },
  mode: RunWriteMode | undefined,
  fileIds: readonly string[],
) {
  const { db } = store;
  if (!mode) return db.exec('BEGIN IMMEDIATE');
  const timeout = Number(store.prepare('PRAGMA busy_timeout').get()!.timeout);
  if (mode === 'defer') throw new RunWriteDeferred(timeout, fileIds);
  try {
    tryBeginWrite(db, timeout);
  } catch (error) {
    if (!db.isTransaction && isWriteContended(error)) throw new RunWriteDeferred(timeout, fileIds);
    throw error;
  }
}

/** Try the writer lock once; restore the connection policy before any application code runs. */
export function tryBeginWrite(db: DatabaseSync, busyTimeout: number) {
  const ambient = db.isTransaction;
  try {
    if (!busyTimeout) return db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('PRAGMA busy_timeout=0');
      db.exec('BEGIN IMMEDIATE');
    } finally {
      db.exec(`PRAGMA busy_timeout=${busyTimeout}`);
    }
  } catch (error) {
    // A lost BEGIN acknowledgement or failed policy restore can leave our lock live.
    if (!ambient && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/** Run a synchronous slice without sleeping inside SQLite, then restore the live connection policy. */
export function withoutSqliteBusyWait<T>(db: DatabaseSync, action: () => T): T {
  // A prepared PRAGMA result retains the value from preparation; do not cache this statement.
  const timeout = Number(db.prepare('PRAGMA busy_timeout').get()!.timeout);
  if (!timeout) return action();
  try {
    db.exec('PRAGMA busy_timeout=0');
    return action();
  } finally {
    db.exec(`PRAGMA busy_timeout=${timeout}`);
  }
}
