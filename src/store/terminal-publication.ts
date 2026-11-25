import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type ExecutionStep, type Run, type RunEvent } from '../core/contracts.js';
import { Fault, checkAbort } from '../core/util.js';
import { AbortableWait } from '../core/abortable-wait.js';
import { UnconfirmedRunCommit } from './run-creation.js';
import {
  checkpointProof,
  freezeCheckpointEvents,
  decodeCheckpointEvents,
} from './checkpoint-proof.js';
import { alignSummaryScope } from './run-snapshot.js';
import type { Approval } from './approval-rows.js';

type Outcome = 'committed' | 'absent' | 'stopped';
export type CheckpointBoundary =
  'model' | 'output' | 'start' | 'wake' | 'decision' | 'caller' | 'opening' | 'suspension';
export const isRegistrationBoundary = (boundary: PendingTerminalCommit['boundary'] | undefined) =>
  boundary === 'opening' || boundary === 'suspension';
/** A sibling can hold an approval registration while a local writer is queued. Retry only
 * the guarded storage operation, never the effect that supplied its data. */
export function afterRegistration(
  store: TerminalPublications,
  run: string,
  write: () => void | Promise<void>,
  allActions = false,
  signal?: AbortSignal,
): void | Promise<void> {
  const pending = (issue: unknown): issue is PendingTerminalCommit =>
    issue instanceof PendingTerminalCommit &&
    issue.runId === run &&
    (allActions ? isActionBoundary(issue.boundary) : isRegistrationBoundary(issue.boundary));
  const wait = (issue: PendingTerminalCommit): Promise<void> =>
    (signal ? issue.wait(signal) : issue.settlement).then((state) => {
      if (state === 'stopped') throw issue;
      return attempt();
    });
  const retry = (e: unknown) => {
    if (pending(e)) return wait(e);
    throw e;
  };
  const attempt = (): void | Promise<void> => {
    if (signal) checkAbort(signal);
    const issue = store.issue(run);
    if (pending(issue)) return wait(issue);
    try {
      const w = write();
      return w?.catch(retry);
    } catch (e) {
      return retry(e);
    }
  };
  return attempt();
}
export const isActionBoundary = (boundary: PendingTerminalCommit['boundary'] | undefined) =>
  boundary === 'decision' || boundary === 'caller' || isRegistrationBoundary(boundary);
export const terminalNotice = (id: string) => 'terminal-unconfirmed:' + id;
export class PendingTerminalCommit extends UnconfirmedRunCommit {
  private observer?: AbortableWait<Outcome>;
  constructor(
    id: string,
    readonly settlement: Promise<Outcome>,
    readonly boundary: 'terminal' | CheckpointBoundary | 'detached' = 'terminal',
  ) {
    super(id);
  }

  wait(signal: AbortSignal): Promise<Outcome> {
    return (this.observer ??= new AbortableWait(this.settlement)).wait(signal);
  }
}
type Receipt = {
  issue: PendingTerminalCommit;
  inspect: () => 'committed' | 'absent' | 'unknown';
  publish: () => void;
  resolve: (state: Outcome) => void;
};
type Storage = { db: DatabaseSync; prepare(sql: string): StatementSync };

/** A COMMIT acknowledgement and in-process publication are distinct. Keep the original
 * event IDs and wakeups until the catalog confirms them; a status column alone cannot. */
export class TerminalPublications {
  private pending = new Map<string, Receipt>();
  private detached = new Map<string, PendingTerminalCommit>();
  private timer?: NodeJS.Timeout;
  private delay = 20;
  private stopped = false;
  constructor(
    private store: Storage,
    private notify: (error: UnconfirmedRunCommit) => void,
  ) {}
  issue(id: string) {
    return this.pending.get(id)?.issue ?? this.detached.get(id);
  }
  pendingRunIds(): Iterable<string> {
    return this.pending.keys();
  }
  /** A live execution no longer owns this database generation. Inspection is still available. */
  detachedRun(id: string, boundary: CheckpointBoundary | 'detached' = 'detached') {
    const held = this.issue(id);
    if (held) return held;
    const fault = new PendingTerminalCommit(id, Promise.resolve('stopped'), boundary);
    this.detached.set(id, fault);
    queueMicrotask(() => {
      if (this.issue(id) === fault) this.notify(fault);
    });
    return fault;
  }
  requireConfirmed(id: string) {
    const issue = this.issue(id);
    if (issue) throw issue;
  }
  hold(
    id: string,
    boundary: 'terminal' | CheckpointBoundary,
    inspect: Receipt['inspect'],
    publish: () => void,
  ): PendingTerminalCommit {
    this.requireConfirmed(id);
    const { promise, resolve } = Promise.withResolvers<Outcome>(),
      issue = new PendingTerminalCommit(id, promise, boundary);
    if (this.stopped) {
      this.detached.set(id, issue);
      resolve('stopped');
    } else {
      this.pending.set(id, { issue, inspect, publish, resolve });
      this.schedule();
    }
    queueMicrotask(() => {
      if (this.issue(id) === issue) this.notify(issue);
    });
    return issue;
  }
  commit(
    run: Run,
    data: {
      saved: string;
      summary: string;
      events: RunEvent[];
      failedSteps?: ExecutionStep[];
      approvals?: Map<string, string>;
      changed: Approval[];
    },
    publish: (saved: Run, events: RunEvent[], approvals: Approval[]) => void,
  ) {
    const { db } = this.store;
    const last = data.events.at(-1)?.type;
    const expected =
      run.status === 'interrupted' ? 'response.incomplete' : 'response.' + run.status;
    const terminalEvent =
      last === expected || (run.status === 'interrupted' && last === 'run.interrupted');
    const eventRows = freezeCheckpointEvents(data.events);
    const matches = checkpointProof(this.store, run, data.saved, data.summary, eventRows, {
      steps: data.failedSteps ?? [],
      approvals: data.approvals,
    });
    // A recovered orphan can still have its old listing scope. Never repair anything during readback.
    if (!terminalEvent || (!matches() && !(alignSummaryScope(this.store, run) && matches())))
      throw new Fault(
        'persistence_failed',
        'The terminal snapshot and its events do not agree; the checkpoint was not committed.',
        500,
      );
    try {
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) throw error;
      const first = data.events[0]!.id,
        id = run.id,
        owner = run.owner,
        subject = run.subject ?? LEGACY_SUBJECT;
      const inspect = (): 'committed' | 'absent' | 'unknown' => {
        if (db.isTransaction) return 'unknown';
        try {
          if (matches()) return 'committed';
          // Even a deleted committed AUTOINCREMENT event advances sqlite_sequence.
          // Other writers may advance it too: that is inconclusive, never permission to retry.
          if (
            this.store
              .prepare(
                `SELECT 1 FROM runs WHERE id=$id AND owner=$owner AND subject=$subject
            AND status IN ('queued','in_progress','requires_action')
            AND EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='events' AND typeof(seq)='integer' AND seq>=0 AND seq<$first)
            AND NOT EXISTS(SELECT 1 FROM events WHERE id>=$first)`,
              )
              .get({ id, owner, subject, first })
          )
            return 'absent';
        } catch {
          /* An unavailable proof is not proof of absence. */
        }
        return 'unknown';
      };
      const seen = inspect();
      if (seen === 'committed') return;
      if (seen === 'absent') throw error;
      // Do not later publish a reference that a producer or an in-process observer can still mutate.
      const saved = data.saved,
        output = JSON.stringify(run.output),
        actions = JSON.stringify(data.changed);
      throw this.hold(id, 'terminal', inspect, () => {
        const view = JSON.parse(saved) as Run;
        view.output = JSON.parse(output);
        publish(view, decodeCheckpointEvents(id, eventRows), JSON.parse(actions));
      });
    }
    if (db.isTransaction)
      throw new Fault('persistence_failed', 'The terminal transaction is still open.', 500);
  }
  private schedule() {
    if (this.stopped || this.timer || !this.pending.size) return;
    this.timer = setTimeout(() => this.poll(), this.delay).unref();
  }
  private poll() {
    this.timer = undefined;
    let progress = false;
    const count = Math.min(this.pending.size, 16),
      end = performance.now() + 4;
    for (
      let i = 0;
      i < count && !this.stopped && this.pending.size && (i === 0 || performance.now() < end);
      i++
    ) {
      const [id, r] = this.pending.entries().next().value!;
      const seen = r.inspect();
      this.pending.delete(id);
      if (seen === 'unknown') {
        this.pending.set(id, r);
        continue;
      }
      progress = true;
      try {
        if (seen === 'committed') r.publish();
      } catch {
        process.emitWarning('A post-commit hook failed after terminal evidence was confirmed.', {
          code: 'OAA_TERMINAL_HOOK_FAILED',
        });
      } finally {
        r.resolve(seen);
      }
    }
    this.delay = progress || !this.pending.size ? 20 : Math.min(1000, this.delay * 2);
    this.schedule();
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const [id, r] of this.pending) {
      this.detached.set(id, r.issue);
      r.resolve('stopped');
    }
    this.pending.clear();
  }
  close() {
    this.stop();
    this.pending.clear();
    this.detached.clear();
  }
}
