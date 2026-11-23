import type { DatabaseSync } from 'node:sqlite';
import type { Run } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import type { UploadGuard } from './file-writer.js';
import type { PendingTerminalCommit, TerminalPublications } from './terminal-publication.js';

type Boundary = 'decision' | 'caller' | 'opening' | 'suspension';
type Store = { db: DatabaseSync; terminalPublications: TerminalPublications };
type Attempt = {
  scope: string;
  action?: string;
  controller: AbortController;
  fence: () => boolean;
};
export const runActionScope = (run: Run) =>
  JSON.stringify([
    run.id,
    run.owner,
    run.subject ?? null,
    run.agentId,
    run.sessionId,
    run.digest,
    run.createdAt,
    run.checkpoint.approvalAuthority ?? null,
  ]);

/** A parked run must not dispatch between a returned action and the publication (or cancellation) of its write. */
export class ActionWrites {
  private active = new Map<string, Set<Attempt>>();
  constructor(private store: Store) {}
  has(run: string) {
    return this.active.has(run);
  }
  hasAction(run: string, action: string) {
    for (const op of this.active.get(run) ?? []) if (op.action === action) return true;
    return false;
  }
  held(run: Run) {
    const group = this.active.get(run.id);
    if (!group?.size) return;
    const scope = runActionScope(run),
      attempts = [...group];
    if (attempts.some((op) => op.scope !== scope))
      throw this.store.terminalPublications.detachedRun(
        run.id,
        attempts[0]!.action ? 'decision' : 'caller',
      );
    return {
      fence: () => attempts.some((op) => op.fence()),
      abort: () => {
        for (const op of group) op.controller.abort();
      },
    };
  }
  begin(run: Run, fence: () => boolean, settled: () => void, action?: string) {
    const group = this.active.get(run.id) ?? new Set<Attempt>(),
      controller = new AbortController();
    const op: Attempt = { scope: runActionScope(run), controller, fence, action };
    this.active.set(run.id, group);
    group.add(op);
    let holding = false;
    const done = () => {
      if (group.delete(op) && !group.size) {
        this.active.delete(run.id);
        settled();
      }
    };
    return {
      guard: (validate: () => void, grant?: UploadGuard): UploadGuard =>
        Object.assign(
          () => {
            if (controller.signal.aborted)
              throw new Fault(
                'cancelled',
                'The run was cancelled before the action was saved.',
                409,
              );
            grant?.();
            validate();
            this.store.terminalPublications.requireConfirmed(run.id);
          },
          {
            onDisconnect(notify: () => void) {
              controller.signal.addEventListener('abort', notify, { once: true });
              const off = grant?.onDisconnect?.(notify);
              return () => {
                controller.signal.removeEventListener('abort', notify);
                off?.();
              };
            },
          },
        ),
      hold: (issue: PendingTerminalCommit) => {
        holding = true;
        void issue.settlement.then(done);
      },
      finish: () => {
        if (!holding) done();
      },
    };
  }
}

/** COMMIT can throw after becoming durable. Only the original rows and audit may publish its notifications. */
export function commitAction(
  store: Store,
  id: string,
  boundary: Boundary,
  first: number,
  before: (first: number) => boolean,
  after: () => boolean,
  delayedPublication: () => () => void,
  hold: (issue: PendingTerminalCommit) => void,
  notSaved: () => Error,
) {
  try {
    store.db.exec('COMMIT');
  } catch (error) {
    if (store.db.isTransaction) throw error;
    const inspect = (): 'committed' | 'absent' | 'unknown' => {
      if (!store.db.isTransaction)
        try {
          if (after()) return 'committed';
          if (before(first)) return 'absent';
        } catch {
          /* Unavailable evidence cannot prove rollback. */
        }
      return 'unknown';
    };
    const seen = inspect();
    if (seen === 'absent') throw notSaved();
    if (seen === 'unknown') {
      const issue = store.terminalPublications.hold(id, boundary, inspect, delayedPublication());
      hold(issue);
      throw issue;
    }
  }
  if (store.db.isTransaction) throw notSaved();
}
