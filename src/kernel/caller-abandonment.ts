import type { Run } from '../core/contracts.js';
import { checkAbort } from '../core/util.js';
import { runActionScope } from '../store/action-writes.js';
import { findPendingRelayRef, type PendingRelayRef } from '../store/approval-rows.js';
import type { Store } from '../store/store.js';
import {
  afterRegistration,
  isActionBoundary,
  PendingTerminalCommit,
} from '../store/terminal-publication.js';
import { callerAction } from './caller-handoff.js';

const MAX_BATCH = 32;
const MAX_BATCH_BYTES = 1024 * 1024;

async function abandonPending(
  store: Store,
  run: Run,
  actions: PendingRelayRef[],
  signal: AbortSignal,
) {
  checkAbort(signal);
  const guard = store.runCheckpoints.guard(run, signal);
  for (;;) {
    try {
      const wait = store.fileWriter.prepare(run.owner, guard, () => {
        guard();
        // A result can commit while the abandonment is waiting for the writer.
        const pending: ReturnType<typeof callerAction>[] = [];
        for (const expected of actions) {
          const current = callerAction(store, run, expected);
          if (current.action.status !== 'pending') continue;
          if (Buffer.byteLength(current.raw) > expected.payloadBytes)
            throw store.terminalPublications.detachedRun(run.id, 'caller');
          pending.push(current);
        }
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
  if (typeof id !== 'string' || !id) return;
  await afterRegistration(
    store.terminalPublications,
    run.id,
    () => {
      store.terminalPublications.requireConfirmed(run.id);
      const ref = findPendingRelayRef(store, run.id, run.owner, id.slice(0, 160));
      return ref ? abandonPending(store, run, [ref], signal) : undefined;
    },
    true,
    signal,
  );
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
    const failed = (error: unknown) => {
      for (const [, waiter] of batch) waiter.reject(error);
    };
    const dispatch = () => {
      store.terminalPublications.requireConfirmed(run.id);
      const planned = batch.map(([id, waiter]) => ({
        ref: findPendingRelayRef(store, run.id, run.owner, id),
        waiter,
      }));
      let refs: PendingRelayRef[] = [];
      let waiters: Waiter[] = [];
      let bytes = 0;
      const send = (actions: PendingRelayRef[], consumers: Waiter[]) => {
        if (actions.length)
          void abandonPending(store, run, actions, signal).then(
            () => {
              for (const waiter of consumers) waiter.resolve();
            },
            (error: unknown) => {
              for (const waiter of consumers) waiter.reject(error);
            },
          );
      };
      for (const { ref, waiter } of planned) {
        if (!ref) {
          waiter.resolve();
          continue;
        }
        if (refs.length && bytes + ref.payloadBytes > MAX_BATCH_BYTES) {
          send(refs, waiters);
          refs = [];
          waiters = [];
          bytes = 0;
        }
        // A previously accepted large action can always be cancelled on its own.
        refs.push(ref);
        waiters.push(waiter);
        bytes += ref.payloadBytes;
      }
      send(refs, waiters);
    };
    try {
      void afterRegistration(store.terminalPublications, run.id, dispatch, true, signal)?.catch(
        failed,
      );
    } catch (error) {
      failed(error);
    }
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
