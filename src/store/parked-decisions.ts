import type { StatementSync } from 'node:sqlite';
import type { Run } from '../core/contracts.js';
import { sha } from '../core/util.js';
import type { Approval } from './approval-rows.js';
import {
  decisionAuditColumns,
  decisionAuditJoin,
  decodedApproval,
  validDecision,
  type DecisionScope,
} from './approval-evidence.js';
import type { TerminalPublications } from './terminal-publication.js';
import { verifyCallerReceipts, type CallerRow } from './caller-receipt.js';

export type ParkedDecisions = {
  actions: Approval[];
  all: string;
  approved: string;
  expires: number;
};
export class RecheckParked extends Error {}
type ParkedView = DecisionScope & {
  checkpoint: Pick<Run['checkpoint'], 'suspension' | 'deadlineAt'>;
};
/** Keep the original SQLite payload spelling for readback. A same-owner decision for another
 * run, or an absent sibling, is not permission to dispatch anything. */
export function parkedDecisions(
  store: { prepare(sql: string): StatementSync; terminalPublications: TerminalPublications },
  run: ParkedView,
): ParkedDecisions {
  const ids = run.checkpoint.suspension?.approvalIds ?? [];
  const invalid = () => store.terminalPublications.detachedRun(run.id, 'wake');
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw invalid();
  if (run.checkpoint.suspension?.kind === 'approval' && !ids.length) throw invalid();
  const actions: Approval[] = [],
    callerRows: CallerRow[] = [],
    all: [string, string][] = [],
    approved: [string, string][] = [];
  let expires = run.checkpoint.deadlineAt ?? Infinity;
  if (ids.length) {
    const rows = store
      .prepare(
        `SELECT a.id,a.payload,${decisionAuditColumns} FROM json_each(?) i JOIN approvals a ON a.id=i.value ${decisionAuditJoin}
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
      if (parsed.callerReceipt !== undefined) callerRows.push({ ...parsed, raw });
      if (
        !validDecision(
          run,
          a,
          parsed.receipt,
          row as Parameters<typeof validDecision>[3],
          parsed.callerReceipt,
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
    expires,
    get all() {
      return (allRows ??= JSON.stringify(all));
    },
    get approved() {
      return (approvedRows ??= JSON.stringify(approved));
    },
  };
}
