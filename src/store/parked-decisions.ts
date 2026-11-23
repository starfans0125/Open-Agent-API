import type { StatementSync } from 'node:sqlite';
import { sha } from '../core/util.js';
import { pendingWaiter, type Approval } from './approval-rows.js';
import type { Run } from '../core/contracts.js';
import {
  decisionAuditColumns,
  decisionAuditJoin,
  decodedApproval,
  validDecision,
  validOpening,
  openingAuditJoin,
  openingAuditColumns,
  openingAudits,
} from './approval-evidence.js';
import type { TerminalPublications } from './terminal-publication.js';
import { verifyCallerReceipts, type CallerRow } from './caller-receipt.js';
import { bindingOf, verifySuspension, type SuspensionView } from './suspension-evidence.js';

export type ParkedDecisions = {
  actions: Approval[];
  all: string;
  approved: string;
  expires: number;
  bindings: string[][];
  openings: ReturnType<typeof openingAudits>;
};
export class RecheckParked extends Error {}
type Catalog = { prepare(sql: string): StatementSync; terminalPublications: TerminalPublications };
export function registrationIsIntact(db: Catalog, run: Run) {
  if (run.checkpoint.suspension?.registration === undefined) return true;
  try {
    parkedDecisions(db, run);
    return true;
  } catch {
    db.terminalPublications.detachedRun(run.id, 'suspension');
    return false;
  }
}
/** A disputed registration is left untouched. Only verified parked human requests follow the normal restart expiry policy. */
export function keepParkedOnRestart(db: Catalog, run: Run): boolean {
  const wait = run.checkpoint.suspension;
  if (!registrationIsIntact(db, run)) return true;
  if (run.status !== 'requires_action' || wait?.kind !== 'approval') return false;
  const waiting = pendingWaiter(db, run.id);
  if (waiting) return waiting === 'caller';
  if (!wait.approvalIds.length) return false;
  // Only a confirmed parked boundary with every referenced decision present may escape interruption.
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM approvals a JOIN json_each(?) x ON x.value=a.id
    WHERE a.run_id=? AND a.owner=? AND json_extract(a.payload,'$.status') IN ('approved','denied','expired')`,
    )
    .get(JSON.stringify(wait.approvalIds), run.id, run.owner);
  return Number(row?.n) === wait.approvalIds.length;
}
/** Keep the original SQLite payload spelling for readback. A same-owner decision for another
 * run, or an absent sibling, is not permission to dispatch anything. */
export function parkedDecisions(store: Catalog, run: SuspensionView): ParkedDecisions {
  const ids = run.checkpoint.suspension?.approvalIds ?? [];
  const invalid = () => store.terminalPublications.detachedRun(run.id, 'wake');
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw invalid();
  if (run.checkpoint.suspension?.kind === 'approval' && !ids.length) throw invalid();
  const actions: Approval[] = [],
    bindings: string[][] = [],
    openings: ReturnType<typeof openingAudits> = [],
    callerRows: CallerRow[] = [],
    all: [string, string][] = [],
    approved: [string, string][] = [];
  let expires = run.checkpoint.deadlineAt ?? Infinity;
  if (ids.length) {
    const rows = store
      .prepare(
        `SELECT a.id,a.payload,${decisionAuditColumns},${openingAuditColumns} FROM json_each(?) i JOIN approvals a ON a.id=i.value ${decisionAuditJoin} ${openingAuditJoin}
      WHERE a.run_id=? AND a.owner=? ORDER BY CAST(i.key AS INTEGER)`,
      )
      .all(JSON.stringify(ids), run.id, run.owner);
    if (rows.length !== ids.length) throw invalid();
    for (const [i, row] of rows.entries()) {
      const raw = String(row.payload);
      let parsed: ReturnType<typeof decodedApproval>;
      try {
        parsed = decodedApproval(raw);
      } catch {
        throw invalid();
      }
      const a = parsed.action;
      if (!validOpening(run, a, parsed.openingReceipt, row))
        throw store.terminalPublications.detachedRun(run.id, 'opening');
      bindings.push(bindingOf(a, parsed.openingReceipt));
      openings.push(...openingAudits(row, parsed.openingReceipt));
      if (parsed.callerReceipt !== undefined) callerRows.push({ ...parsed, raw });
      if (
        !validDecision(
          run,
          a,
          parsed.receipt,
          row as Parameters<typeof validDecision>[3],
          parsed.callerReceipt,
          parsed.openingReceipt,
        )
      )
        throw store.terminalPublications.detachedRun(
          run.id,
          parsed.callerReceipt || a.kind === 'client_tool' ? 'caller' : 'decision',
        );
      if (
        !a ||
        a.id !== ids[i] ||
        a.id !== row.id ||
        a.runId !== run.id ||
        a.owner !== run.owner ||
        !['pending', 'approved', 'denied', 'expired'].includes(a.status) ||
        !Number.isFinite(a.expiresAt)
      )
        throw invalid();
      const item: [string, string] = [a.id, raw];
      actions.push(a);
      all.push(item);
      if (a.status === 'approved') approved.push(item);
      if (a.status === 'pending') expires = Math.min(expires, a.expiresAt);
    }
  }
  verifyCallerReceipts(store, run, callerRows);
  verifySuspension(store, run, bindings, actions);
  const wake = run.checkpoint.suspension?.wake;
  if (wake !== undefined) {
    if (
      !wake ||
      !Array.isArray(wake.approvalIds) ||
      !wake.approvalIds.length ||
      !Number.isSafeInteger(wake.event) ||
      wake.event <= 0 ||
      !Number.isSafeInteger(wake.time) ||
      !/^wake_[0-9a-f]{32}$/.test(wake.receipt)
    )
      throw invalid();
    const original = new Set(wake.approvalIds);
    const signed = approved.filter(([id]) => original.has(id));
    if (
      signed.length !== wake.approvalIds.length ||
      sha(JSON.stringify(signed)) !== wake.digest ||
      !store
        .prepare(
          `SELECT 1 FROM events e WHERE id=? AND run_id=? AND time=? AND type='run.queued'
        AND payload='{"reason":"approval_resolved"}' AND NOT EXISTS(SELECT 1 FROM events n WHERE n.run_id=e.run_id
        AND n.id>e.id AND n.type IN ('run.queued','run.parked','response.created'))`,
        )
        .get(wake.event, run.id, wake.time)
    )
      throw invalid();
  }
  // Scanning a parked run or rechecking its start does not need an encoded write batch.
  let allRows: string | undefined, approvedRows: string | undefined;
  return {
    actions,
    bindings,
    openings,
    expires,
    get all() {
      return (allRows ??= JSON.stringify(all));
    },
    get approved() {
      return (approvedRows ??= JSON.stringify(approved));
    },
  };
}
