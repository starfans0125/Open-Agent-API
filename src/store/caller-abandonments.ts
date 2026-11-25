import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Run } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { changeApprovalRows, type Approval } from './approval-rows.js';
import { checkpointProof } from './checkpoint-proof.js';
import type { EventInput } from './output.js';
import type { RunCheckpointCommit } from './run-checkpoints.js';
import type { TerminalPublications } from './terminal-publication.js';

type Storage = {
  db: DatabaseSync;
  prepare(sql: string): StatementSync;
  terminalPublications: TerminalPublications;
};

export class CallerAbandonments {
  constructor(
    private readonly store: Storage,
    private readonly record: (run: Run, events: EventInput[], op: RunCheckpointCommit) => void,
  ) {}

  /** Owns the commit. An acknowledgement error is not evidence of rollback. */
  commit(run: Run, pending: { action: Approval; raw: string }[]): void {
    const s = this.store;
    const actions = pending.map(({ action }) => ({
      ...action,
      status: 'expired' as const,
      response: { abandoned: true },
    }));
    const approvals = new Map<string, string>();
    const notSaved = () =>
      new Fault('persistence_failed', 'Could not verify the caller cancellation checkpoint.', 500);
    const prior = s
      .prepare(
        `SELECT r.payload AS saved,m.payload AS summary FROM runs r
        JOIN run_summaries m ON m.run_id=r.id WHERE r.id=? AND r.owner=?`,
      )
      .get(run.id, run.owner);
    if (!prior) throw notSaved();
    const before = checkpointProof(s, run, String(prior.saved), String(prior.summary), '[]', {
      steps: [],
      approvals: new Map(pending.map(({ action, raw }) => [action.id, raw])),
    });
    this.record(run, [], {
      live: run,
      resolveActions: (view) => changeApprovalRows(s, view, actions, approvals),
      commit: (view, saved, summary, events, publish) => {
        // Reuse the exact snapshot/summary/approval proof. This checkpoint has no new events.
        const matches = checkpointProof(s, view, saved, summary, '[]', { steps: [], approvals });
        if (events.length || approvals.size !== actions.length || !matches()) throw notSaved();
        try {
          s.db.exec('COMMIT');
        } catch (error) {
          if (s.db.isTransaction) throw error;
          const inspect = () => {
            try {
              if (!s.db.isTransaction) {
                if (matches()) return 'committed' as const;
                // The exact pending rows cannot reappear after commit in this run generation.
                if (before()) return 'absent' as const;
              }
            } catch {
              // Readback failure cannot establish that the write was rolled back.
            }
            return 'unknown' as const;
          };
          const seen = inspect();
          if (seen === 'committed') return;
          if (seen === 'absent') throw notSaved();
          const output = JSON.stringify(view.output);
          throw s.terminalPublications.hold(run.id, 'caller', inspect, () => {
            const confirmed = JSON.parse(saved) as Run;
            confirmed.output = JSON.parse(output);
            publish(confirmed, []);
          });
        }
        if (s.db.isTransaction) throw notSaved();
      },
    });
  }
}
