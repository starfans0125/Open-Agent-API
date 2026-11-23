import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, terminal, type Run, type RunEvent } from '../core/contracts.js';
import { Fault, id } from '../core/util.js';
import { decodedApproval, publicApproval, sealDecision } from './approval-evidence.js';
import type { Approval } from './approval-rows.js';
import {
  checkpointProof,
  encodeCheckpointEvents,
  sameParkedGeneration,
} from './checkpoint-proof.js';
import type { FileWriter, UploadGuard } from './file-writer.js';
import type { CommitNotice } from './commit-notifications.js';
import type { EventInput } from './output.js';
import { runCheckpointScope } from './run-checkpoints.js';
import type { TerminalPublications, PendingTerminalCommit } from './terminal-publication.js';
import { updateWaiting } from './waiting.js';

type Store = {
  db: DatabaseSync;
  prepare(sql: string): StatementSync;
  fileWriter: FileWriter;
  terminalPublications: TerminalPublications;
};
type Journal = {
  insert(run: string, event: EventInput): RunEvent;
  publish(run: string, events: RunEvent[], extra?: CommitNotice[]): void;
};
type Attempt = { action: string; scope: string; abort: AbortController; fence: () => boolean };
const stale = () => new Fault('stale_approval', 'Approval is no longer pending.', 409);
const notSaved = () =>
  new Fault('persistence_failed', 'The approval decision was not recorded.', 500);
const cancelled = () =>
  new Fault('cancelled', 'The run was cancelled before this decision was saved.', 409);

/** The operator's vote is distinct from opening an approval and from waking the scheduler.
 * Only this operation may change an existing pending row on behalf of a manual decision. */
export class ApprovalDecisions {
  private active = new Map<string, Set<Attempt>>();
  constructor(
    private store: Store,
    private journal: Journal,
  ) {}
  has(run: string) {
    return this.active.has(run);
  }
  held(run: Run) {
    const group = this.active.get(run.id);
    if (!group?.size) return;
    const scope = runCheckpointScope(run);
    for (const op of group)
      if (op.scope !== scope) throw this.store.terminalPublications.detachedRun(run.id, 'decision');
    const first = group.values().next().value!;
    return {
      fence: first.fence,
      abort: () => {
        for (const op of group) op.abort.abort();
      },
    };
  }
  record(
    run: Run,
    before: Approval,
    choice: 'approve' | 'deny',
    response: Record<string, unknown>,
    actor: string,
    settled: () => void,
    grant?: UploadGuard,
  ): void | Promise<void> {
    const s = this.store,
      runId = run.id,
      owner = run.owner,
      actionId = before.id;
    s.terminalPublications.requireConfirmed(runId);
    for (const op of this.active.get(runId) ?? [])
      if (op.action === actionId)
        throw new Fault(
          'stale_approval',
          'A decision for this approval is already being recorded.',
          409,
        );
    const read = () =>
      s
        .prepare(
          `SELECT r.payload AS saved,m.payload AS summary,a.payload AS pending,CAST(r.rowid AS TEXT) AS ordinal,
      coalesce((SELECT max(id) FROM events WHERE run_id=r.id),0) AS cursor
      FROM runs r JOIN run_summaries m ON m.run_id=r.id JOIN approvals a ON a.run_id=r.id AND a.owner=r.owner
      WHERE r.id=? AND r.owner=? AND r.subject=? AND a.id=?`,
        )
        .get(runId, owner, run.subject ?? LEGACY_SUBJECT, actionId);
    const row = read();
    if (!row) throw stale();
    let saved = String(row.saved),
      summary = String(row.summary);
    const pending = String(row.pending),
      original = decodedApproval(pending);
    const view = JSON.parse(saved) as Run;
    view.subject ??= run.subject ?? LEGACY_SUBJECT;
    const origin = { ordinal: String(row.ordinal), cursor: Number(row.cursor) },
      scope = runCheckpointScope(view);
    if (
      original.receipt !== undefined &&
      before.status === 'pending' &&
      original.action.status === 'pending'
    )
      throw s.terminalPublications.detachedRun(runId, 'decision');
    if (
      scope !== runCheckpointScope(run) ||
      view.createdAt !== run.createdAt ||
      view.checkpoint.approvalAuthority !== run.checkpoint.approvalAuthority ||
      terminal(view.status) ||
      before.status !== 'pending' ||
      !['tool', 'native', 'reconcile'].includes(before.kind) ||
      !Number.isFinite(before.expiresAt) ||
      before.owner !== owner ||
      before.runId !== runId ||
      JSON.stringify(original.action) !== JSON.stringify(before)
    )
      throw stale();
    const beforeProof = () =>
      checkpointProof(s, view, saved, summary, '[]', {
        decision: origin,
        approved: JSON.stringify([[actionId, pending]]),
      });
    let prior = beforeProof();
    const op: Attempt = {
      action: actionId,
      scope,
      abort: new AbortController(),
      fence: sameParkedGeneration(s, view, saved, summary, origin),
    };
    const nonce = id('decision'),
      expires = Math.min(before.expiresAt, view.checkpoint.deadlineAt ?? Infinity);
    // Freeze caller-owned response objects before joining the writer queue.
    const action = JSON.parse(
      JSON.stringify({ ...before, status: choice === 'approve' ? 'approved' : 'denied', response }),
    ) as Approval;
    const group = this.active.get(runId) ?? new Set<Attempt>();
    this.active.set(runId, group);
    group.add(op);
    let hold: PendingTerminalCommit | undefined;
    const done = () => {
      if (!group.delete(op)) return;
      if (!group.size) {
        this.active.delete(runId);
        settled();
      }
    };
    const guard = Object.assign(
      () => {
        if (op.abort.signal.aborted) throw cancelled();
        grant?.();
        if (Date.now() >= expires) throw stale();
        s.terminalPublications.requireConfirmed(runId);
      },
      {
        onDisconnect(notify: () => void) {
          op.abort.signal.addEventListener('abort', notify, { once: true });
          const off = grant?.onDisconnect?.(notify);
          return () => {
            op.abort.signal.removeEventListener('abort', notify);
            off?.();
          };
        },
      },
    );
    const write = (): undefined => {
      guard();
      if (!prior()) {
        if (!op.fence()) throw s.terminalPublications.detachedRun(runId, 'decision');
        // A sibling decision may refresh only the waiting summary or delivery cursor. Never rebase a changed action.
        const fresh = read();
        if (!fresh || fresh.pending !== pending) throw stale();
        saved = String(fresh.saved);
        summary = String(fresh.summary);
        prior = beforeProof();
        if (!prior()) throw s.terminalPublications.detachedRun(runId, 'decision');
      }
      const event = this.journal.insert(runId, {
        type: 'approval.resolved',
        data: { approval_id: actionId, decision: choice, actor },
      });
      const stored = sealDecision(view, action, nonce, event);
      if (
        !s
          .prepare(
            'UPDATE approvals SET payload=? WHERE id=? AND run_id=? AND owner=? AND payload=?',
          )
          .run(stored, actionId, runId, owner, pending).changes
      )
        throw stale();
      const { notices, payload } = updateWaiting(
        s,
        runId,
        owner,
        view.agentId,
        view.status,
        summary,
      );
      const after = checkpointProof(s, view, saved, payload, encodeCheckpointEvents([event]), {
        decision: origin,
        event: event.id,
        approved: JSON.stringify([[actionId, stored]]),
      });
      if (!after()) throw notSaved();
      guard();
      const publish = () =>
        this.journal.publish(
          runId,
          [event],
          [{ name: 'approval:' + actionId, value: publicApproval(stored) }, ...notices],
        );
      try {
        s.db.exec('COMMIT');
      } catch (error) {
        if (s.db.isTransaction) throw error;
        const inspect = (): 'committed' | 'absent' | 'unknown' => {
          if (!s.db.isTransaction)
            try {
              if (after()) return 'committed';
              if (prior(event.id)) return 'absent';
            } catch {
              /* Only readable evidence can settle this vote. */
            }
          return 'unknown';
        };
        const seen = inspect();
        if (seen === 'absent') throw notSaved();
        if (seen === 'unknown') {
          hold = s.terminalPublications.hold(runId, 'decision', inspect, publish);
          void hold.settlement.then(done);
          throw hold;
        }
      }
      if (s.db.isTransaction) throw notSaved();
      publish();
    };
    const finish = () => {
      if (!hold) done();
    };
    try {
      const wait = s.fileWriter.prepare(owner, guard, write);
      if (wait) return wait.finally(finish);
      finish();
    } catch (error) {
      finish();
      throw error;
    }
  }
}
