import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ExecutionStep, Run } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { changeApprovalRows, pendingWaiter, type Approval } from './approval-rows.js';
import {
  checkpointProof,
  decodeCheckpointEvents,
  encodeCheckpointEvents,
} from './checkpoint-proof.js';
import type { EventInput } from './output.js';
import type { RunCheckpointCommit } from './run-checkpoints.js';
import { writeStepRow } from './step-commit.js';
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
  commit(
    live: Run,
    run: Run,
    pending: { action: Approval; raw: string; stepBytes: number }[],
  ): void {
    const s = this.store;
    const actions = pending.map(({ action }) => ({
      ...action,
      status: 'expired' as const,
      response: { abandoned: true },
    }));
    const approvals = new Map<string, string>();
    const notSaved = () =>
      new Fault('persistence_failed', 'Could not verify the caller cancellation checkpoint.', 500);
    const bridge = live.checkpoint.bridge;
    const savedBridge = run.checkpoint.bridge;
    if (!bridge || !savedBridge) throw s.terminalPublications.detachedRun(run.id, 'caller');
    const next: Run = {
      ...live,
      checkpoint: {
        ...live.checkpoint,
        bridge: { ...bridge, delivered: savedBridge.delivered },
        ...(run.checkpoint.toolChoice?.mode === 'none' ? { toolChoice: { mode: 'none' } } : {}),
      },
    };
    const oldSteps = new Map<string, string>();
    const failedSteps = new Map<string, string>();
    const steps: ExecutionStep[] = [];
    const events: EventInput[] = [];
    for (const { action, stepBytes } of pending) {
      const raw = s
        .prepare('SELECT payload FROM steps WHERE id=? AND run_id=?')
        .get(action.stepId, run.id)?.payload;
      if (typeof raw !== 'string' || Buffer.byteLength(raw) > stepBytes)
        throw s.terminalPublications.detachedRun(run.id, 'caller');
      const step = JSON.parse(raw) as ExecutionStep;
      if (
        step.id !== action.stepId ||
        step.runId !== run.id ||
        step.status !== 'pending' ||
        step.callId !== action.detail.relay_call_id
      )
        throw s.terminalPublications.detachedRun(run.id, 'caller');
      oldSteps.set(step.id, raw);
      steps.push({ ...step, status: 'failed', error: 'client_tool_abandoned' });
      events.push({
        type: 'tool.failed',
        data: { step_id: step.id, code: 'client_tool_abandoned', uncertain: false },
      });
    }
    const prior = s
      .prepare(
        `SELECT r.payload AS saved,m.payload AS summary FROM runs r
        JOIN run_summaries m ON m.run_id=r.id WHERE r.id=? AND r.owner=?`,
      )
      .get(run.id, run.owner);
    if (!prior) throw notSaved();
    const before = checkpointProof(s, run, String(prior.saved), String(prior.summary), '[]', {
      rawSteps: oldSteps,
      approvals: new Map(pending.map(({ action, raw }) => [action.id, raw])),
    });
    this.record(next, events, {
      live,
      resolveActions: (view) => {
        for (const step of steps) {
          const payload = JSON.stringify(step);
          writeStepRow(s, step, payload);
          failedSteps.set(step.id, payload);
        }
        const changed = changeApprovalRows(s, view, actions, approvals);
        view.status = pendingWaiter(s, view.id) ? 'requires_action' : 'in_progress';
        return changed;
      },
      commit: (view, saved, summary, events, publish) => {
        const audit = encodeCheckpointEvents(events);
        const matches = checkpointProof(s, view, saved, summary, audit, {
          rawSteps: failedSteps,
          approvals,
        });
        if (
          events.length !== steps.length ||
          failedSteps.size !== steps.length ||
          approvals.size !== actions.length ||
          !matches()
        )
          throw notSaved();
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
            publish(confirmed, decodeCheckpointEvents(run.id, audit));
          });
        }
        if (s.db.isTransaction) throw notSaved();
      },
    });
  }
}
