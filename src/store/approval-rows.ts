import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { Fault } from '../core/util.js';
import { publicApproval, type Approval } from './approval-evidence.js';
export type { Approval };

type Db = { prepare(sql: string): StatementSync };
const isPending = "json_valid(payload) AND json_extract(payload,'$.status')='pending'";
const pending = 'run_id=? AND ' + isPending;
const relayId = "json_extract(payload,'$.detail.relay_call_id')";
const isPendingRelay = `${isPending} AND json_extract(payload,'$.kind')='client_tool' AND ${relayId} IS NOT NULL`;
const pendingRelayRow = `FROM approvals WHERE run_id=? AND owner=? AND ${isPendingRelay} AND ${relayId}=? ORDER BY rowid LIMIT 1`;
export function installApprovalIndexes(db: DatabaseSync) {
  db.exec(`CREATE INDEX IF NOT EXISTS approval_pending_run ON approvals(run_id) WHERE ${isPending};
    CREATE INDEX IF NOT EXISTS approval_step_run ON approvals(run_id,json_extract(payload,'$.stepId')) WHERE json_valid(payload);
    CREATE INDEX IF NOT EXISTS approval_pending_relay ON approvals(run_id,owner,${relayId}) WHERE ${isPendingRelay};`);
}

export function findPendingRelayApproval(
  db: Db,
  runId: string,
  owner: string,
  callId: string,
): Approval | undefined {
  const row = db.prepare(`SELECT payload ${pendingRelayRow}`).get(runId, owner, callId);
  return row ? publicApproval(row.payload) : undefined;
}

export type PendingRelayRef = {
  id: string;
  stepId: string;
  payloadBytes: number;
  stepBytes: number;
};

/** Budget a queued cancellation without retaining its potentially large arguments. */
export function findPendingRelayRef(
  db: Db,
  runId: string,
  owner: string,
  callId: string,
): PendingRelayRef | undefined {
  const row = db
    .prepare(
      `SELECT id,json_extract(payload,'$.stepId') AS step_id,length(CAST(payload AS BLOB)) AS bytes,
       coalesce((SELECT length(CAST(s.payload AS BLOB)) FROM steps s
        WHERE s.run_id=approvals.run_id AND s.id=json_extract(approvals.payload,'$.stepId')),0) AS step_bytes
       ${pendingRelayRow}`,
    )
    .get(runId, owner, callId);
  if (!row) return;
  if (
    typeof row.id !== 'string' ||
    typeof row.step_id !== 'string' ||
    typeof row.bytes !== 'number' ||
    typeof row.step_bytes !== 'number'
  )
    throw new Fault('persistence_failed', 'Invalid stored caller action reference.', 500);
  return { id: row.id, stepId: row.step_id, payloadBytes: row.bytes, stepBytes: row.step_bytes };
}
export function approvalRows(db: Db, runId: string): Approval[] {
  return db
    .prepare('SELECT payload FROM approvals WHERE run_id=? ORDER BY rowid')
    .all(runId)
    .map((row) => publicApproval(row.payload));
}
export function approvalRow(db: Db, id: string, owner: string): Approval {
  const row = db.prepare('SELECT payload FROM approvals WHERE id=? AND owner=?').get(id, owner);
  if (!row) throw new Fault('approval_not_found', 'Approval not found.', 404);
  return publicApproval(row.payload);
}
export function pendingApprovals(db: Db, runId: string, kind?: Approval['kind']): Approval[] {
  return db
    .prepare(
      `SELECT payload FROM approvals WHERE ${pending}${kind ? " AND json_extract(payload,'$.kind')=?" : ''} ORDER BY rowid`,
    )
    .all(runId, ...(kind ? [kind] : []))
    .map((row) => publicApproval(row.payload));
}
export function pendingApprovalIds(db: Db, runId: string, kind?: Approval['kind']): string[] {
  return db
    .prepare(
      `SELECT id FROM approvals WHERE ${pending}${kind ? " AND json_extract(payload,'$.kind')=?" : ''} ORDER BY rowid`,
    )
    .all(runId, ...(kind ? [kind] : []))
    .map((row) => String(row.id));
}
export function findStepApproval(
  db: Db,
  runId: string,
  stepId: string,
  match: (a: Approval) => boolean,
): Approval | undefined {
  for (const row of db
    .prepare(
      "SELECT payload FROM approvals WHERE json_valid(payload) AND run_id=? AND json_extract(payload,'$.stepId')=? ORDER BY rowid DESC",
    )
    .iterate(runId, stepId)) {
    const a = publicApproval(row.payload);
    if (match(a)) return a;
  }
  return undefined;
}
export function selectedApprovals(db: Db, runId: string, ids: string[]): Approval[] {
  if (!ids.length) return [];
  return db
    .prepare(
      'SELECT a.payload FROM json_each(?) i CROSS JOIN approvals a ON a.id=i.value AND a.run_id=? ORDER BY a.rowid',
    )
    .all(JSON.stringify([...new Set(ids)]), runId)
    .map((row) => publicApproval(row.payload));
}
export function pendingWaiter(db: Db, runId: string): 'owner' | 'caller' | undefined {
  const row = db
    .prepare(
      `SELECT EXISTS(SELECT 1 FROM approvals WHERE ${pending} AND json_extract(payload,'$.kind')!='client_tool') AS human,
    EXISTS(SELECT 1 FROM approvals WHERE ${pending}) AS waiting`,
    )
    .get(runId, runId)!;
  return row.human ? 'owner' : row.waiting ? 'caller' : undefined;
}
export function writeApprovalRow(db: Db, a: Approval) {
  const changed = db
    .prepare(
      `INSERT INTO approvals VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=CASE WHEN json_type(approvals.payload,'$.openingReceipt')='object'
        THEN json_set(excluded.payload,'$.openingReceipt',json_extract(approvals.payload,'$.openingReceipt')) ELSE excluded.payload END
        WHERE approvals.run_id=excluded.run_id AND approvals.owner=excluded.owner`,
    )
    .run(a.id, a.runId, a.owner, JSON.stringify(a));
  if (!changed.changes)
    throw new Fault('approval_not_found', 'Approval does not belong to this run.', 404);
}
/** Called inside the run checkpoint transaction; notifications are published by its caller after commit. */
export function changeApprovalRows(
  db: Db,
  run: { id: string; owner: string },
  actions: 'expire' | Approval[],
  evidence?: Map<string, string>,
): Approval[] {
  if (actions === 'expire')
    return db
      .prepare(
        `UPDATE approvals SET payload=json_set(payload,'$.status','expired')
    WHERE run_id=? AND owner=? AND json_extract(payload,'$.status')='pending' RETURNING payload`,
      )
      .all(run.id, run.owner)
      .map((row) => {
        const payload = String(row.payload),
          action = publicApproval(payload);
        evidence?.set(action.id, payload);
        return action;
      });
  for (const a of actions) {
    if (a.runId !== run.id || a.owner !== run.owner)
      throw new Fault('approval_not_found', 'Approval does not belong to this run.', 404);
    writeApprovalRow(db, a);
    if (evidence)
      evidence.set(
        a.id,
        String(db.prepare('SELECT payload FROM approvals WHERE id=?').get(a.id)!.payload),
      );
  }
  return actions;
}
