import { createHash } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type RunEvent } from '../core/contracts.js';
import { sha } from '../core/util.js';
import { projectedTypesSql, type OutputCursor } from './output.js';
import {
  decodedApproval,
  validDecision,
  validOpening,
  openingAuditJoin,
  openingAuditColumns,
  type Approval,
  type CallerReceipt,
  type DecisionScope,
} from './approval-evidence.js';
import type { TerminalPublications } from './terminal-publication.js';

type Catalog = { prepare(sql: string): StatementSync; terminalPublications: TerminalPublications };
type Facts = Omit<CallerReceipt, 'digest'>;
type Member = { action: Approval; event: number; time: number; audit: string };
export type CallerRow = ReturnType<typeof decodedApproval> & { raw: string };
function digest(scope: DecisionScope, r: Facts, members: Member[]) {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify([
      scope.id,
      scope.owner,
      scope.subject ?? LEGACY_SUBJECT,
      scope.agentId,
      scope.sessionId,
      scope.digest,
      scope.createdAt,
      scope.checkpoint.approvalAuthority ?? null,
      r.attempt,
      r.first,
      r.last,
      r.count,
      r.cursor,
      r.delivered,
      r.none,
      r.outputCursor,
      r.base,
      r.baselineDigest,
    ]),
  );
  for (const m of members) hash.update(JSON.stringify([m.event, m.time, m.audit, m.action]));
  return hash.digest('hex');
}
export function callerReceipt(
  scope: DecisionScope,
  attempt: string,
  cursor: number,
  delivered: number,
  none: boolean,
  output: OutputCursor,
  events: RunEvent[],
  actions: Approval[],
): CallerReceipt {
  const facts = {
    attempt,
    first: events[0]!.id,
    last: events.at(-1)!.id,
    count: events.length,
    cursor,
    delivered,
    none,
    outputCursor: output.cursor,
    base: output.base,
    baselineDigest: sha(output.baseline),
  };
  return {
    ...facts,
    digest: digest(
      scope,
      facts,
      events.map((e, i) => ({
        event: e.id,
        time: e.time,
        audit: JSON.stringify(e.data),
        action: actions[i]!,
      })),
    ),
  };
}
function validRange(r: CallerReceipt) {
  return (
    !!r &&
    /^return_[a-f0-9]{32}$/.test(r.attempt) &&
    /^[a-f0-9]{64}$/.test(r.digest) &&
    /^[a-f0-9]{64}$/.test(r.baselineDigest) &&
    [r.count, r.first, r.last, r.cursor, r.delivered, r.base, r.outputCursor].every(
      Number.isSafeInteger,
    ) &&
    r.base >= 0 &&
    r.outputCursor >= r.base &&
    r.outputCursor <= r.cursor &&
    r.count > 0 &&
    r.count <= 64 &&
    r.cursor >= 0 &&
    r.first > r.cursor &&
    r.last >= r.first &&
    r.delivered >= 0 &&
    typeof r.none === 'boolean'
  );
}
function sameReceipt(a: CallerReceipt | undefined, b: CallerReceipt) {
  return (
    !!a &&
    a.attempt === b.attempt &&
    a.first === b.first &&
    a.last === b.last &&
    a.count === b.count &&
    a.cursor === b.cursor &&
    a.delivered === b.delivered &&
    a.none === b.none &&
    a.outputCursor === b.outputCursor &&
    a.base === b.base &&
    a.baselineDigest === b.baselineDigest &&
    a.digest === b.digest
  );
}
/** The indexed audit interval names the whole transaction. A surviving sibling, or an approved
 * status by itself, cannot turn a disputed batch into an accepted caller result. */
export function verifyCallerReceipts(store: Catalog, scope: DecisionScope, requested: CallerRow[]) {
  if (!requested.length) return;
  const invalid = () => store.terminalPublications.detachedRun(scope.id, 'caller');
  const groups = new Map<string, { receipt: CallerReceipt; wanted: Map<string, CallerRow> }>();
  for (const row of requested) {
    const { action, callerReceipt: r, receipt } = row;
    if (r === undefined) {
      if (receipt && action.kind === 'client_tool') throw invalid();
      continue;
    } // Legacy results have neither receipt.
    if (
      !validRange(r) ||
      !receipt ||
      receipt.attempt !== r.attempt ||
      action.kind !== 'client_tool' ||
      action.status !== 'approved'
    )
      throw invalid();
    let group = groups.get(r.attempt);
    if (!group) groups.set(r.attempt, (group = { receipt: r, wanted: new Map() }));
    if (!sameReceipt(group.receipt, r)) throw invalid();
    group.wanted.set(action.id, row);
  }
  for (const { receipt: r, wanted } of groups.values()) {
    const rows = store
      .prepare(
        `WITH origin AS MATERIALIZED(SELECT p.id,b.payload AS baseline FROM runs p JOIN run_output_baselines b ON b.run_id=p.id AND b.cursor=$base
      WHERE p.id=$run AND p.owner=$owner AND p.subject=$subject AND p.agent_id=$agent AND p.session_id=$session
        AND json_extract(p.payload,'$.digest')=$digest AND json_extract(p.payload,'$.createdAt')=$created AND json_extract(p.payload,'$.checkpoint.approvalAuthority') IS $authority
        AND json_extract(p.payload,'$.checkpoint.bridge.delivered')>=$delivered AND ($none=0 OR json_extract(p.payload,'$.checkpoint.toolChoice.mode')='none')
        AND $output=coalesce((SELECT o.id FROM events o WHERE o.run_id=p.id AND o.id>b.cursor AND o.id<=$cursor AND o.type IN (${projectedTypesSql}) ORDER BY o.id DESC LIMIT 1),b.cursor))
      SELECT e.id,e.time,e.type,e.payload AS audit,a.id AS action_id,a.payload,${openingAuditColumns},CASE WHEN e.id=$first THEN origin.baseline END AS baseline
      FROM origin CROSS JOIN events e ON e.run_id=origin.id LEFT JOIN approvals a ON a.id=CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$.approval_id') END
        AND a.run_id=origin.id AND a.owner=$owner ${openingAuditJoin}
      WHERE e.id BETWEEN $first AND $last ORDER BY e.id LIMIT 65`,
      )
      .all({
        base: r.base,
        run: scope.id,
        owner: scope.owner,
        subject: scope.subject ?? LEGACY_SUBJECT,
        agent: scope.agentId,
        session: scope.sessionId,
        digest: scope.digest,
        created: scope.createdAt,
        authority: scope.checkpoint.approvalAuthority ?? null,
        delivered: r.delivered,
        none: Number(r.none),
        output: r.outputCursor,
        cursor: r.cursor,
        first: r.first,
        last: r.last,
      });
    if (
      rows.length !== r.count ||
      rows[0]?.id !== r.first ||
      rows.at(-1)?.id !== r.last ||
      typeof rows[0].baseline !== 'string' ||
      sha(rows[0].baseline) !== r.baselineDigest
    )
      throw invalid();
    const members: Member[] = [],
      seen = new Set<string>();
    for (const row of rows) {
      if (
        row.type !== 'approval.resolved' ||
        typeof row.payload !== 'string' ||
        typeof row.audit !== 'string'
      )
        throw invalid();
      const expected = wanted.get(String(row.action_id));
      if (expected && expected.raw !== row.payload) throw invalid();
      let parsed: ReturnType<typeof decodedApproval>, audit;
      try {
        parsed = expected ?? decodedApproval(row.payload);
        audit = JSON.parse(row.audit);
      } catch {
        throw invalid();
      }
      const a = parsed.action;
      if (
        !sameReceipt(parsed.callerReceipt, r) ||
        !validOpening(scope, a, parsed.openingReceipt, row) ||
        !validDecision(
          scope,
          a,
          parsed.receipt,
          {
            audit_id: row.id,
            audit_type: row.type,
            audit_time: row.time,
            audit_payload: row.audit,
          },
          r,
          parsed.openingReceipt,
        ) ||
        a.kind !== 'client_tool' ||
        a.status !== 'approved' ||
        a.runId !== scope.id ||
        a.owner !== scope.owner ||
        a.response?.cursor !== r.cursor ||
        typeof a.response?.output !== 'string' ||
        audit?.approval_id !== a.id ||
        audit.kind !== 'client_tool' ||
        audit.decision !== 'approve' ||
        seen.has(a.id)
      )
        throw invalid();
      seen.add(a.id);
      members.push({ action: a, event: Number(row.id), time: Number(row.time), audit: row.audit });
    }
    if ([...wanted.keys()].some((k) => !seen.has(k)) || digest(scope, r, members) !== r.digest)
      throw invalid();
  }
}

const nativeChecks = new WeakMap<
  Catalog,
  Map<string, { members: CallerRow[]; done: Promise<void> }>
>();
/** Parallel native waiters share only the verification in this microtask, never a cached verdict across writes. */
export function verifyNativeReturn(store: Catalog, scope: DecisionScope, raw: string) {
  const member = { ...decodedApproval(raw), raw },
    receipt = member.callerReceipt;
  if (!receipt) return;
  let checks = nativeChecks.get(store);
  if (!checks) nativeChecks.set(store, (checks = new Map()));
  const key = JSON.stringify([scope.id, receipt.attempt]);
  const pending = checks.get(key);
  if (pending) {
    pending.members.push(member);
    return pending.done;
  }
  const members = [member],
    done = Promise.resolve().then(() => {
      checks.delete(key);
      try {
        verifyCallerReceipts(store, scope, members);
      } catch {
        throw store.terminalPublications.detachedRun(scope.id, 'caller');
      }
    });
  checks.set(key, { members, done });
  return done;
}
