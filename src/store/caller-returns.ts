import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type Run } from '../core/contracts.js';
import { Fault, RetryLaterFault, id } from '../core/util.js';
import { ActionWrites, commitAction, runActionScope } from './action-writes.js';
import {
  decodedApproval,
  sealDecision,
  type Approval,
  validOpening,
  openingAuditColumns,
  openingAuditJoin,
  openingAudits,
} from './approval-evidence.js';
import { callerReceipt, verifyCallerReceipts } from './caller-receipt.js';
import {
  checkpointProof,
  decodeCheckpointEvents,
  encodeCheckpointEvents,
  sameParkedGeneration,
} from './checkpoint-proof.js';
import { UploadWaitBudget, type FileWriter, type UploadGuard } from './file-writer.js';
import type { EventInput, OutputCursor } from './output.js';
import type { RunCheckpointCommit } from './run-checkpoints.js';
import type { TerminalPublications } from './terminal-publication.js';

export type ClientResult = { call_id: string; output: string };
type Return = { run: Run; cursor: number };
type Store = {
  db: DatabaseSync;
  prepare(sql: string): StatementSync;
  fileWriter: FileWriter;
  terminalPublications: TerminalPublications;
  run(id: string, owner: string, subject?: string): Run;
  outputFence(id: string): OutputCursor & { matches: () => boolean };
};
type RecordChange = (run: Run, events: EventInput[], op: RunCheckpointCommit) => void;
type Row = ReturnType<typeof decodedApproval> & {
  raw: string;
  opening: ReturnType<typeof openingAudits>;
};
const stale = () =>
  new Fault('invalid_continuation', 'The caller tool batch is no longer pending on this run.', 409);
const notSaved = () =>
  new Fault(
    'persistence_failed',
    'The caller results were not recorded. Return the existing outputs again without running the tools again.',
    500,
  );
const pairs = (rows: Row[]) => JSON.stringify(rows.map((r) => [r.action.id, r.raw]));
const cursorOf = (rows: Row[]) =>
  Math.min(...rows.map((r) => Number(r.action.response?.cursor ?? 0)));
function requestIdentity({ status: _status, response: _response, ...request }: Approval) {
  return JSON.stringify(request);
}
function entries(s: Store, run: Run, ids: string[]) {
  const rows = s
    .prepare(
      `SELECT a.id,a.payload,${openingAuditColumns} FROM json_each(?) i CROSS JOIN approvals a ON a.id=i.value AND a.run_id=? AND a.owner=? ${openingAuditJoin}
    ORDER BY CAST(i.key AS INTEGER)`,
    )
    .all(JSON.stringify(ids), run.id, run.owner);
  if (rows.length !== ids.length) return;
  const out: Row[] = [];
  for (const [i, row] of rows.entries()) {
    const raw = String(row.payload),
      parsed = decodedApproval(raw),
      a = parsed.action;
    if (
      a.id !== ids[i] ||
      a.id !== row.id ||
      a.runId !== run.id ||
      a.owner !== run.owner ||
      a.kind !== 'client_tool' ||
      !['pending', 'approved'].includes(a.status) ||
      !Number.isFinite(a.expiresAt)
    ) {
      if (parsed.callerReceipt !== undefined || parsed.receipt?.attempt?.startsWith('return_'))
        throw s.terminalPublications.detachedRun(run.id, 'caller');
      return;
    }
    if (!validOpening(run, a, parsed.openingReceipt, row))
      throw s.terminalPublications.detachedRun(run.id, 'opening');
    out.push({ ...parsed, raw, opening: openingAudits(row, parsed.openingReceipt) });
  }
  s.terminalPublications.requireConfirmed(run.id);
  verifyCallerReceipts(s, run, out);
  return out;
}
function source(s: Store, run: Run) {
  const row = s
    .prepare(
      `SELECT r.status,r.payload AS saved,m.payload AS summary,CAST(r.rowid AS TEXT) AS ordinal,
    coalesce((SELECT max(id) FROM events WHERE run_id=r.id),0) AS cursor
    FROM runs r JOIN run_summaries m ON m.run_id=r.id AND m.owner=r.owner AND m.subject=r.subject AND m.agent_id=r.agent_id AND m.status=r.status AND m.ordinal=r.rowid
    WHERE r.id=? AND r.owner=? AND r.subject=? AND r.agent_id=? AND r.session_id=?`,
    )
    .get(run.id, run.owner, run.subject ?? LEGACY_SUBJECT, run.agentId, run.sessionId);
  if (!row) throw s.terminalPublications.detachedRun(run.id, 'caller');
  const saved = String(row.saved),
    summary = String(row.summary),
    view = JSON.parse(saved) as Run;
  view.subject ??= run.subject ?? LEGACY_SUBJECT;
  if (view.status !== row.status || runActionScope(view) !== runActionScope(run))
    throw s.terminalPublications.detachedRun(run.id, 'caller');
  return {
    saved,
    summary,
    view,
    origin: { ordinal: String(row.ordinal), cursor: Number(row.cursor) },
  };
}
/** A return writes every pending result, its audit, the delivered output boundary and any tool option together. */
export class CallerReturns {
  private waitBudget = new UploadWaitBudget(
    () =>
      new RetryLaterFault(
        'persistence_failed',
        'Too many caller results are waiting for storage; resend the existing outputs later.',
        503,
        1,
      ),
  );
  constructor(
    private s: Store,
    private writes: ActionWrites,
    private record: RecordChange,
  ) {}
  submit(
    run: Run,
    results: ClientResult[],
    actor: string,
    disableTools: boolean,
    settled: () => void,
    grant?: UploadGuard,
  ): Return | Promise<Return> | undefined {
    const s = this.s,
      ids = results.map((r) => r.call_id);
    if (!ids.length || ids.length > 64 || new Set(ids).size !== ids.length) return;
    const rows = entries(s, run, ids);
    if (!rows) return;
    const initial = source(s, run),
      pending = rows.filter((r) => r.action.status === 'pending');
    const result = (cursor: number) => {
      grant?.();
      s.terminalPublications.requireConfirmed(run.id);
      const fresh = s.run(run.id, run.owner, run.subject);
      if (runActionScope(fresh) !== runActionScope(run))
        throw s.terminalPublications.detachedRun(run.id, 'caller');
      return { run: fresh, cursor };
    };
    if (!pending.length) {
      grant?.();
      // An authenticated replay is read-only, even if the new request supplies a different tool option.
      settled();
      return result(cursorOf(rows));
    }
    if (
      initial.view.status !== 'requires_action' ||
      !initial.view.checkpoint.bridge ||
      pending.some((r) => Date.now() >= r.action.expiresAt)
    )
      return;
    const fence = sameParkedGeneration(
      s,
      initial.view,
      initial.saved,
      initial.summary,
      initial.origin,
      true,
    );
    const delivery = s.outputFence(run.id);
    const priorProof = (state: typeof initial, items: Row[]) =>
      checkpointProof(
        s,
        state.view,
        state.saved,
        state.summary,
        JSON.stringify(items.flatMap((row) => row.opening)),
        {
          caller: state.origin,
          approved: pairs(items),
        },
      );
    const original = priorProof(initial, rows);
    const outputs = new Map(results.map((r) => [r.call_id, r.output])),
      attempt = id('return');
    const op = this.writes.begin(run, fence, settled),
      expires = Math.min(
        initial.view.checkpoint.deadlineAt ?? Infinity,
        ...pending.map((r) => r.action.expiresAt),
      );
    let writing = false;
    const guard = op.guard(() => {
      if (
        Date.now() >= expires &&
        (writing || !entries(s, run, ids)?.every((r) => r.action.status === 'approved'))
      )
        throw stale();
    }, grant);
    let cursor = 0,
      releaseBudget: (() => void) | undefined;
    const write = (): undefined => {
      guard();
      // Usually no other writer ran. One compare covers the run, exact event head and all
      // original action bytes, so the already decoded request need not be loaded a second time.
      const unchanged = original(),
        current = unchanged ? initial : source(s, run),
        batch = unchanged ? rows : entries(s, current.view, ids);
      if (!batch) throw stale();
      if (unchanged && pending.length !== rows.length) verifyCallerReceipts(s, run, rows);
      const remaining = batch.filter((r) => r.action.status === 'pending');
      if (current.origin.ordinal !== initial.origin.ordinal)
        throw s.terminalPublications.detachedRun(run.id, 'caller');
      for (const [i, r] of batch.entries()) {
        const before = rows[i]!;
        if (before.raw === r.raw) continue;
        // Concurrent submissions may only turn a requested pending call into its verified result.
        if (
          before.action.status !== 'pending' ||
          r.action.status !== 'approved' ||
          !r.callerReceipt ||
          requestIdentity(before.action) !== requestIdentity(r.action)
        )
          throw stale();
      }
      if (!remaining.length) {
        cursor = cursorOf(batch);
        s.db.exec('ROLLBACK');
        return;
      }
      writing = true;
      guard();
      if (current.view.status !== 'requires_action' || !current.view.checkpoint.bridge)
        throw stale();
      if (!unchanged && !fence()) {
        if (initial.view.checkpoint.suspension?.kind === 'approval')
          throw s.terminalPublications.detachedRun(run.id, 'caller');
        throw stale();
      }
      const before = unchanged ? original : priorProof(current, batch);
      if (!unchanged && !before()) throw s.terminalPublications.detachedRun(run.id, 'caller');
      if (!delivery.matches()) throw s.terminalPublications.detachedRun(run.id, 'caller');
      const actions = remaining.map(({ action }) => ({
        ...action,
        status: 'approved' as const,
        response: { output: outputs.get(action.id)!, cursor: current.origin.cursor },
      }));
      const specs: EventInput[] = actions.map((a) => ({
        type: 'approval.resolved',
        data: { approval_id: a.id, decision: 'approve', actor, kind: 'client_tool' },
      }));
      const stored = new Map(batch.map((r) => [r.action.id, r.raw]));
      this.record(current.view, specs, {
        live: current.view,
        resolveActions: (view, events) => {
          const bridge = view.checkpoint.bridge!;
          if (
            !Number.isSafeInteger(bridge.delivered) ||
            bridge.delivered < 0 ||
            bridge.delivered > view.output.length ||
            events.length !== actions.length
          )
            throw notSaved();
          bridge.delivered = view.output.length;
          if (disableTools) view.checkpoint.toolChoice = { mode: 'none' };
          const receipt = callerReceipt(
            view,
            attempt,
            current.origin.cursor,
            bridge.delivered,
            view.checkpoint.toolChoice?.mode === 'none',
            delivery,
            events,
            actions,
          );
          for (const [index, a] of actions.entries()) {
            const raw = sealDecision(
              view,
              a,
              attempt,
              events[index]!,
              receipt,
              remaining[index]!.openingReceipt,
            );
            if (
              !s
                .prepare(
                  'UPDATE approvals SET payload=? WHERE id=? AND run_id=? AND owner=? AND payload=?',
                )
                .run(raw, a.id, run.id, run.owner, stored.get(a.id)!).changes
            )
              throw stale();
            stored.set(a.id, raw);
          }
          cursor = events.at(-1)!.id;
          return actions;
        },
        commit: (view, saved, summary, events, publish) => {
          const encoded = encodeCheckpointEvents(events),
            first = events[0]!.id;
          const exact = checkpointProof(
            s,
            view,
            saved,
            summary,
            encodeCheckpointEvents(
              events,
              batch.flatMap((row) => row.opening),
            ),
            {
              caller: current.origin,
              event: first,
              approved: JSON.stringify([...stored]),
            },
          );
          // exact already checks the issued member bytes, audits and updated run. An interval
          // with gaps must not contain another event for this run masquerading as a member.
          const last = events.at(-1)!.id,
            after = () =>
              exact() &&
              delivery.matches() &&
              (last - first + 1 === events.length ||
                Number(
                  s
                    .prepare(
                      'SELECT count(*) AS n FROM events WHERE run_id=? AND id BETWEEN ? AND ?',
                    )
                    .get(run.id, first, last)!.n,
                ) === events.length);
          if (!after()) throw notSaved();
          guard();
          commitAction(
            s,
            run.id,
            'caller',
            first,
            (first) => delivery.matches() && before(first),
            after,
            () => {
              const output = JSON.stringify(view.output);
              return () => {
                const savedRun = JSON.parse(saved) as Run;
                savedRun.output = JSON.parse(output);
                publish(savedRun, decodeCheckpointEvents(run.id, encoded));
              };
            },
            op.hold,
            notSaved,
          );
        },
      });
    };
    const finish = () => {
      releaseBudget?.();
      op.finish();
    };
    try {
      const wait = s.fileWriter.prepare(run.owner, guard, write, {
        onWait: () => {
          const size =
            Buffer.byteLength(initial.saved) +
            rows.reduce((n, r) => n + Buffer.byteLength(r.raw), 0) +
            [...outputs.values()].reduce((n, x) => n + Buffer.byteLength(x), 0);
          releaseBudget = this.waitBudget.take(run.owner, size);
        },
      });
      if (wait) return wait.finally(finish).then(() => result(cursor));
      finish();
      return result(cursor);
    } catch (error) {
      finish();
      throw error;
    }
  }
}
