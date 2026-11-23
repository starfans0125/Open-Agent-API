import type { StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type Run, type RunEvent } from '../core/contracts.js';
import { sha } from '../core/util.js';
export type Approval = {
  id: string;
  runId: string;
  owner: string;
  stepId: string;
  kind: 'tool' | 'native' | 'reconcile' | 'client_tool';
  detail: Record<string, unknown>;
  response?: Record<string, unknown>;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  expiresAt: number;
};

export type DecisionScope = Pick<
  Run,
  'id' | 'owner' | 'subject' | 'agentId' | 'sessionId' | 'digest' | 'createdAt'
> & {
  checkpoint: Pick<Run['checkpoint'], 'approvalAuthority'>;
};
type Receipt = { attempt: string; event: number; digest: string };
type Stored = Approval & { decisionReceipt?: Receipt };
type Audit = {
  audit_id: unknown;
  audit_time: unknown;
  audit_type: unknown;
  audit_payload: unknown;
};
export const decisionAuditColumns =
  'e.id AS audit_id,e.time AS audit_time,e.type AS audit_type,e.payload AS audit_payload';
export const decisionAuditJoin = `LEFT JOIN events e ON e.run_id=a.run_id AND e.id=CASE WHEN json_valid(a.payload) THEN json_extract(a.payload,'$.decisionReceipt.event') END`;

export function decodedApproval(raw: string) {
  const { decisionReceipt, ...action } = JSON.parse(raw) as Stored;
  return { action, receipt: decisionReceipt };
}
export const publicApproval = (raw: unknown): Approval => decodedApproval(String(raw)).action;
function fingerprint(
  run: DecisionScope,
  action: Approval,
  attempt: string,
  event: number,
  time: number,
  audit: string,
) {
  return sha(
    JSON.stringify([
      run.id,
      run.owner,
      run.subject ?? LEGACY_SUBJECT,
      run.agentId,
      run.sessionId,
      run.digest,
      run.createdAt,
      run.checkpoint.approvalAuthority ?? null,
      attempt,
      action,
      event,
      time,
      audit,
    ]),
  );
}
export function sealDecision(
  run: DecisionScope,
  action: Approval,
  attempt: string,
  event: RunEvent,
) {
  const receipt: Receipt = {
    attempt,
    event: event.id,
    digest: fingerprint(run, action, attempt, event.id, event.time, JSON.stringify(event.data)),
  };
  return JSON.stringify({ ...action, decisionReceipt: receipt });
}
/** Legacy actions have no receipt. New manual decisions bind the exact decision and its audit to the originating run. */
export function validDecision(
  run: DecisionScope,
  action: Approval,
  receipt: Receipt | undefined,
  row: Audit,
) {
  if (receipt === undefined) return true;
  return (
    !!receipt &&
    /^decision_[a-f0-9]{32}$/.test(receipt.attempt) &&
    ['approved', 'denied'].includes(action.status) &&
    action.runId === run.id &&
    action.owner === run.owner &&
    Number.isSafeInteger(receipt.event) &&
    receipt.event === row.audit_id &&
    row.audit_type === 'approval.resolved' &&
    typeof row.audit_time === 'number' &&
    typeof row.audit_payload === 'string' &&
    receipt.digest ===
      fingerprint(run, action, receipt.attempt, receipt.event, row.audit_time, row.audit_payload)
  );
}
export function confirmedApproval(
  store: { prepare(sql: string): StatementSync },
  run: DecisionScope,
  id: string,
) {
  const row = store
    .prepare(
      `SELECT a.payload,${decisionAuditColumns} FROM approvals a JOIN runs r ON r.id=a.run_id AND r.owner=a.owner ${decisionAuditJoin}
    WHERE a.id=? AND a.run_id=? AND a.owner=? AND r.subject=? AND r.agent_id=? AND r.session_id=?
    AND r.status IN ('queued','in_progress','requires_action') AND json_extract(r.payload,'$.digest')=?
    AND json_extract(r.payload,'$.createdAt')=? AND json_extract(r.payload,'$.checkpoint.approvalAuthority') IS ?`,
    )
    .get(
      id,
      run.id,
      run.owner,
      run.subject ?? LEGACY_SUBJECT,
      run.agentId,
      run.sessionId,
      run.digest,
      run.createdAt,
      run.checkpoint.approvalAuthority ?? null,
    );
  if (!row) return;
  const { action, receipt } = decodedApproval(String(row.payload));
  if (
    action.id === id &&
    action.owner === run.owner &&
    action.runId === run.id &&
    validDecision(run, action, receipt, row as Audit)
  )
    return { action, source: String(row.payload) };
  return;
}
