import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { Fault } from '../core/util.js';

// Index only the small status value, never the step input or output.
// Keep a sentinel for unreadable rows so a status view cannot silently drop them.
const stepStatus =
  "CASE WHEN json_valid(payload) THEN json_extract(payload,'$.status') ELSE -1 END";
const unreadableApproval = 'NOT json_valid(payload)';

export function installRunStateIndexes(db: DatabaseSync): void {
  db.exec(`CREATE INDEX IF NOT EXISTS step_run_status ON steps(run_id,${stepStatus});
    CREATE INDEX IF NOT EXISTS approval_unreadable_run ON approvals(run_id) WHERE ${unreadableApproval}`);
}

export function runPendingActions(db: { prepare(sql: string): StatementSync }, runId: string) {
  if (
    db
      .prepare(`SELECT 1 FROM approvals WHERE run_id=? AND ${unreadableApproval} LIMIT 1`)
      .get(runId)
  )
    throw new Fault('persistence_failed', 'Run contains an unreadable approval.', 500);
  return db
    .prepare(
      "SELECT id,json_extract(payload,'$.kind') AS kind,json_extract(payload,'$.expiresAt') AS expires FROM approvals WHERE run_id=? AND json_valid(payload) AND json_extract(payload,'$.status')='pending' ORDER BY rowid LIMIT 6",
    )
    .all(runId);
}

export function runStepCounts(db: { prepare(sql: string): StatementSync }, runId: string) {
  const rows = db
    .prepare(
      `SELECT ${stepStatus} AS status,count(*) AS n FROM steps WHERE run_id=? GROUP BY status`,
    )
    .all(runId);
  if (rows.some((row) => row.status === -1))
    throw new Fault('persistence_failed', 'Run contains unreadable step state.', 500);
  return Object.fromEntries(rows.map((row) => [String(row.status), Number(row.n)]));
}
