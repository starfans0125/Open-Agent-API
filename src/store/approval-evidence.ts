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
export type OpeningReceipt = Receipt;
export type CallerReceipt = {
  outputCursor: number;
  base: number;
  baselineDigest: string;
  attempt: string;
  first: number;
  last: number;
  count: number;
  cursor: number;
  delivered: number;
  none: boolean;
  digest: string;
};
type Stored = Approval & {
  openingReceipt?: OpeningReceipt;
  decisionReceipt?: Receipt;
  callerReceipt?: CallerReceipt;
};
type Audit = {
  audit_id: unknown;
  audit_time: unknown;
  audit_type: unknown;
  audit_payload: unknown;
};
export const decisionAuditColumns =
  'e.id AS audit_id,e.time AS audit_time,e.type AS audit_type,e.payload AS audit_payload';
export const decisionAuditJoin = `LEFT JOIN events e ON e.run_id=a.run_id AND e.id=CASE WHEN json_valid(a.payload) THEN json_extract(a.payload,'$.decisionReceipt.event') END`;
export const openingAuditColumns =
  'o.id AS open_id,o.type AS open_type,o.time AS open_time,o.payload AS open_payload';
export const openingAuditJoin = `LEFT JOIN events o ON o.run_id=a.run_id AND o.id=CASE WHEN json_valid(a.payload) THEN json_extract(a.payload,'$.openingReceipt.event') END`;
export const openingAudits = (
  row: Record<string, unknown>,
  opening?: OpeningReceipt,
): [number, string, number, string][] =>
  opening
    ? [[opening.event, 'run.requires_action', Number(row.open_time), String(row.open_payload)]]
    : [];

export function decodedApproval(raw: string) {
  const { openingReceipt, decisionReceipt, callerReceipt, ...action } = JSON.parse(raw) as Stored;
  return { action, openingReceipt, receipt: decisionReceipt, callerReceipt };
}
export const publicApproval = (raw: unknown): Approval => decodedApproval(String(raw)).action;
export function originalRequest({ status: _status, response: _response, ...request }: Approval) {
  return request;
}
function openingDigest(
  run: DecisionScope,
  a: Approval,
  attempt: string,
  event: number,
  time: number,
  payload: string,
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
      originalRequest(a),
      attempt,
      event,
      time,
      payload,
    ]),
  );
}
export function sealOpening(
  run: DecisionScope,
  action: Approval,
  attempt: string,
  event: RunEvent,
) {
  const openingReceipt: OpeningReceipt = {
    attempt,
    event: event.id,
    digest: openingDigest(run, action, attempt, event.id, event.time, JSON.stringify(event.data)),
  };
  return JSON.stringify({ ...action, openingReceipt });
}
export function validOpening(
  run: DecisionScope,
  action: Approval,
  r: OpeningReceipt | undefined,
  row: Record<string, unknown>,
) {
  if (r === undefined) return true; // Previously opened actions have no registration receipt.
  return (
    !!r &&
    /^open_[a-f0-9]{32}$/.test(r.attempt) &&
    Number.isSafeInteger(r.event) &&
    r.event > 0 &&
    r.event === row.open_id &&
    action.runId === run.id &&
    action.owner === run.owner &&
    row.open_type === 'run.requires_action' &&
    typeof row.open_time === 'number' &&
    typeof row.open_payload === 'string' &&
    r.digest === openingDigest(run, action, r.attempt, r.event, row.open_time, row.open_payload)
  );
}
function fingerprint(
  run: DecisionScope,
  action: Approval,
  attempt: string,
  event: number,
  time: number,
  audit: string,
  caller?: CallerReceipt,
  opening?: OpeningReceipt,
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
      ...(caller ? [caller] : []),
      ...(opening ? [opening] : []),
    ]),
  );
}
export function sealDecision(
  run: DecisionScope,
  action: Approval,
  attempt: string,
  event: RunEvent,
  caller?: CallerReceipt,
  opening?: OpeningReceipt,
) {
  const receipt: Receipt = {
    attempt,
    event: event.id,
    digest: fingerprint(
      run,
      action,
      attempt,
      event.id,
      event.time,
      JSON.stringify(event.data),
      caller,
      opening,
    ),
  };
  return JSON.stringify({
    ...action,
    decisionReceipt: receipt,
    ...(caller ? { callerReceipt: caller } : {}),
    ...(opening ? { openingReceipt: opening } : {}),
  });
}
/** Legacy actions have no receipt. New manual decisions bind the exact decision and its audit to the originating run. */
export function validDecision(
  run: DecisionScope,
  action: Approval,
  receipt: Receipt | undefined,
  row: Audit,
  caller?: CallerReceipt,
  opening?: OpeningReceipt,
) {
  if (receipt === undefined)
    return caller === undefined && !(opening && action.status === 'approved');
  return (
    !!receipt &&
    (caller
      ? action.kind === 'client_tool' &&
        action.status === 'approved' &&
        /^return_[a-f0-9]{32}$/.test(receipt.attempt) &&
        receipt.attempt === caller.attempt
      : action.kind !== 'client_tool' && /^decision_[a-f0-9]{32}$/.test(receipt.attempt)) &&
    ['approved', 'denied'].includes(action.status) &&
    action.runId === run.id &&
    action.owner === run.owner &&
    Number.isSafeInteger(receipt.event) &&
    receipt.event === row.audit_id &&
    row.audit_type === 'approval.resolved' &&
    typeof row.audit_time === 'number' &&
    typeof row.audit_payload === 'string' &&
    receipt.digest ===
      fingerprint(
        run,
        action,
        receipt.attempt,
        receipt.event,
        row.audit_time,
        row.audit_payload,
        caller,
        opening,
      )
  );
}
export function confirmedApproval(
  store: { prepare(sql: string): StatementSync },
  run: DecisionScope,
  id: string,
) {
  const row = store
    .prepare(
      `SELECT a.payload,${decisionAuditColumns},${openingAuditColumns},json_extract(r.payload,'$.checkpoint.bridge.delivered') AS delivered,json_extract(r.payload,'$.checkpoint.toolChoice.mode') AS choice FROM approvals a JOIN runs r ON r.id=a.run_id AND r.owner=a.owner ${decisionAuditJoin} ${openingAuditJoin}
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
  const {
    action,
    openingReceipt: opening,
    receipt,
    callerReceipt: caller,
  } = decodedApproval(String(row.payload));
  if (
    action.id === id &&
    action.owner === run.owner &&
    action.runId === run.id &&
    validOpening(run, action, opening, row) &&
    validDecision(run, action, receipt, row as Audit, caller, opening) &&
    (!caller ||
      (typeof row.delivered === 'number' &&
        row.delivered >= caller.delivered &&
        (!caller.none || row.choice === 'none')))
  )
    return { action, source: String(row.payload) };
  return;
}
