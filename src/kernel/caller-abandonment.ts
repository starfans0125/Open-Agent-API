import type { Run } from '../core/contracts.js';
import { checkAbort } from '../core/util.js';
import { runActionScope } from '../store/action-writes.js';
import { findPendingRelayApproval } from '../store/approval-rows.js';
import type { Store } from '../store/store.js';
import { isActionBoundary, PendingTerminalCommit } from '../store/terminal-publication.js';
import { callerAction } from './caller-handoff.js';

const MAX_BATCH = 32;

async function abandonPending(store: Store, run: Run, ids: readonly string[], signal: AbortSignal) {
  checkAbort(signal);
  const actions = ids
    .map((id) => findPendingRelayApproval(store, run.id, run.owner, id))
    .filter((action) => action !== undefined);
  if (!actions.length) return;
  const guard = store.runCheckpoints.guard(run, signal);
  for (;;) {
    try {
      const wait = store.fileWriter.prepare(run.owner, guard, () => {
        guard();
        // A result can commit while the abandonment is waiting for the writer.
        const pending = actions
          .map((action) => callerAction(store, run, action))
          .filter(({ action }) => action.status === 'pending');
        if (!pending.length) {
          store.db.exec('ROLLBACK');
          return;
        }
        const saved = store.run(run.id, run.owner, run.subject);
        if (runActionScope(saved) !== runActionScope(run))
          throw store.terminalPublications.detachedRun(run.id, 'caller');
        store.callerAbandonments.commit(saved, pending);
      });
      if (wait) await wait;
      return;
    } catch (error) {
      if (
        !(error instanceof PendingTerminalCommit) ||
        !isActionBoundary(error.boundary) ||
        (await error.wait(signal)) === 'stopped'
      )
        throw error;
    }
  }
}

export async function abandonCallerTool(store: Store, run: Run, id: unknown, signal: AbortSignal) {
  if (typeof id === 'string' && id) await abandonPending(store, run, [id.slice(0, 160)], signal);
}

/** Coalesce ready cancellations from the same run without a timer or a new wire message. */
export function queueCallerAbandonments(store: Store, run: Run, signal: AbortSignal) {
  type Waiter = ReturnType<typeof Promise.withResolvers<void>>;
  const queued = new Map<string, Waiter>();
  let scheduled = false;
  const flush = () => {
    const batch: [string, Waiter][] = [];
    for (const entry of queued) {
      batch.push(entry);
      queued.delete(entry[0]);
      if (batch.length === MAX_BATCH) break;
    }
    scheduled = queued.size > 0;
    if (scheduled) queueMicrotask(flush);
    void abandonPending(
      store,
      run,
      batch.map(([id]) => id),
      signal,
    ).then(
      () => {
        for (const [, waiter] of batch) waiter.resolve();
      },
      (error: unknown) => {
        for (const [, waiter] of batch) waiter.reject(error);
      },
    );
  };
  return (id: string): Promise<void> => {
    const prior = queued.get(id);
    if (prior) return prior.promise;
    const waiter = Promise.withResolvers<void>();
    queued.set(id, waiter);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(flush);
    }
    return waiter.promise;
  };
}
