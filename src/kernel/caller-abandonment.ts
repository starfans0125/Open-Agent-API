import type { Run } from '../core/contracts.js';
import { setTimeout as yieldTurn } from 'node:timers/promises';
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
const BETWEEN_BATCH_MS = 4;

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
        const pending: (ReturnType<typeof callerAction> & { stepBytes: number })[] = [];
        for (const expected of actions) {
          const current = callerAction(store, run, expected);
          if (current.action.status !== 'pending') continue;
          if (Buffer.byteLength(current.raw) > expected.payloadBytes)
            throw store.terminalPublications.detachedRun(run.id, 'caller');
          pending.push({ ...current, stepBytes: expected.stepBytes });
        }
        if (!pending.length) {
          store.db.exec('ROLLBACK');
          return;
        }
        const saved = store.run(run.id, run.owner, run.subject);
        if (runActionScope(saved) !== runActionScope(run))
          throw store.terminalPublications.detachedRun(run.id, 'caller');
        store.callerAbandonments.commit(run, saved, pending);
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

/** Coalesce one run's ready cancellations, yielding only between writer transactions. */
export function queueCallerAbandonments(store: Store, run: Run, signal: AbortSignal) {
  type Waiter = ReturnType<typeof Promise.withResolvers<void>>;
  type Batch = [string, Waiter][];
  type Group = { refs: PendingRelayRef[]; waiters: Waiter[]; bytes: number; stepBytes: number };
  const queued = new Map<string, Waiter>();
  let scheduled = false;
  const dispatch = async (batch: Batch) => {
    const groups: Group[] = [];
    const prepare = () => {
      store.terminalPublications.requireConfirmed(run.id);
      const planned = batch.map(([id, waiter]) => ({
        ref: findPendingRelayRef(store, run.id, run.owner, id),
        waiter,
      }));
      let group: Group | undefined;
      for (const { ref, waiter } of planned) {
        if (!ref) {
          waiter.resolve();
          continue;
        }
        if (
          !group ||
          group.bytes + ref.payloadBytes > MAX_BATCH_BYTES ||
          group.stepBytes + ref.stepBytes > MAX_BATCH_BYTES
        ) {
          group = { refs: [], waiters: [], bytes: 0, stepBytes: 0 };
          groups.push(group);
        }
        // A previously accepted large action can always be cancelled on its own.
        group.refs.push(ref);
        group.waiters.push(waiter);
        group.bytes += ref.payloadBytes;
        group.stepBytes += ref.stepBytes;
      }
    };
    const ready = afterRegistration(store.terminalPublications, run.id, prepare, true, signal);
    if (ready) await ready;
    for (const [index, { refs, waiters }] of groups.entries()) {
      if (index && !signal.aborted) await yieldTurn(BETWEEN_BATCH_MS);
      try {
        await abandonPending(store, run, refs, signal);
        for (const waiter of waiters) waiter.resolve();
      } catch (error) {
        for (const waiter of waiters) waiter.reject(error);
      }
    }
  };
  const flush = async () => {
    while (queued.size) {
      const batch: Batch = [];
      for (const entry of queued) {
        batch.push(entry);
        queued.delete(entry[0]);
        if (batch.length === MAX_BATCH) break;
      }
      try {
        await dispatch(batch);
      } catch (error) {
        for (const [, waiter] of batch) waiter.reject(error);
      }
      if (queued.size && !signal.aborted) await yieldTurn(BETWEEN_BATCH_MS);
    }
    scheduled = false;
  };
  return (id: string): Promise<void> => {
    const prior = queued.get(id);
    if (prior) return prior.promise;
    const waiter = Promise.withResolvers<void>();
    queued.set(id, waiter);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => void flush());
    }
    return waiter.promise;
  };
}
