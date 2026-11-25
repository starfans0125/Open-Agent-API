import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { RunStatus } from '../core/contracts.js';

const reasons = new Set(['gateway_restarted', 'shutting_down', 'cancelled']);
export const isRecoveryCause = (code?: string) => !!code && reasons.has(code);
const recoverable = `status='interrupted' AND json_valid(payload)
  AND json_type(payload,'$.checkpoint.durability')='object'
  AND json_extract(payload,'$.error.code') IN (${[...reasons].map((s) => `'${s}'`).join(',')})`;

export function indexRecoveryCandidates(db: DatabaseSync) {
  db.exec(`CREATE INDEX IF NOT EXISTS run_auto_recovery ON runs(status) WHERE ${recoverable}`);
}

type Reader = { prepare(sql: string): StatementSync };

/** Only IDs are batched. No live SQLite iterator spans a recovery write. */
function* scanRunIds(store: Reader, where: string, args: readonly string[] = []) {
  const ceiling = store.prepare('SELECT CAST(max(rowid) AS TEXT) AS bound FROM runs').get()?.bound;
  if (ceiling == null) return;
  const last = BigInt(String(ceiling));
  let first = -(2n ** 63n);
  const page = store.prepare(
    `SELECT CAST(rowid AS TEXT) AS position,id FROM runs
     WHERE rowid BETWEEN ? AND ? AND (${where}) ORDER BY rowid LIMIT 64`,
  );
  while (first <= last) {
    const rows = page.all(first, last, ...args);
    if (!rows.length) return;
    first = BigInt(String(rows.at(-1)!.position)) + 1n;
    for (const row of rows) yield String(row.id);
    if (rows.length < 64) return;
  }
}

export function recoveryCandidates(store: Reader): Generator<string> {
  return scanRunIds(store, recoverable);
}

export function startupRunIds(store: Reader, statuses: readonly RunStatus[]): Generator<string> {
  return scanRunIds(store, `status IN (${statuses.map(() => '?').join(',')})`, statuses);
}
