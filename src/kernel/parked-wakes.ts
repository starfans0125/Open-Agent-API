import { setTimeout as delay } from 'node:timers/promises';
import type { Run } from '../core/contracts.js';
import { ElapsedRunDeadline, Fault } from '../core/util.js';
import { isCheckpointUnavailable } from '../store/checkpoint.js';
import { RecheckParked, type ParkedDecisions } from '../store/parked-decisions.js';
import {
  CheckpointPersistenceFailure,
  runCheckpointScope,
  type WakeProof,
} from '../store/run-checkpoints.js';
import type { Store } from '../store/store.js';
import { PendingTerminalCommit, isActionBoundary } from '../store/terminal-publication.js';

type Hooks = {
  closing(): boolean;
  parked(id: string): boolean;
  queued(id: string): void;
  retry(id: string, immediate: boolean): void;
  cancelLocked(run: Run): void;
};
type Wake = {
  run: Run;
  scope: string;
  controller: AbortController;
  fence: () => boolean;
  drained: PromiseWithResolvers<void>;
  cancel?: PromiseWithResolvers<void>;
};
const stopping = () => new Fault('shutting_down', 'The scheduler is shutting down.', 503);

/** The lane owns only local publication. It never occupies an execution slot or repeats a decision. */
export class ParkedWakes {
  private active = new Map<string, Wake>();
  private stopSignal = new AbortController();
  constructor(
    private store: Store,
    private hooks: Hooks,
  ) {}
  has(id: string) {
    return this.active.has(id);
  }
  stop() {
    this.stopSignal.abort();
    for (const w of this.active.values()) w.controller.abort();
    return [...this.active.values()].map((w) => w.drained.promise);
  }
  cancel(run: Run): Promise<void> | undefined {
    const w = this.active.get(run.id);
    if (!w) return;
    if (runCheckpointScope(run) !== w.scope)
      throw this.store.terminalPublications.detachedRun(run.id, 'wake');
    if (!w.cancel) {
      w.cancel = Promise.withResolvers<void>();
      // The caller may already have received 409 while the original wake is being inspected.
      void w.cancel.promise.catch(() => {});
      w.controller.abort();
    }
    return w.cancel.promise;
  }
  /** Cancellation while an operator decision waits for SQLite has not reached a wake yet. */
  cancelDecision(run: Run, fence: () => boolean) {
    const existing = this.cancel(run);
    if (existing) return existing;
    const w: Wake = {
      run,
      scope: runCheckpointScope(run),
      controller: new AbortController(),
      fence,
      drained: Promise.withResolvers<void>(),
    };
    this.active.set(run.id, w);
    const cancelled = this.cancel(run)!;
    void this.cancelStored(w);
    return cancelled;
  }
  begin(run: Run, decisions: ParkedDecisions) {
    if (this.active.has(run.id)) return;
    const before = this.store.runCheckpoints.sourceOf(run);
    if (!before?.samePark) throw this.store.terminalPublications.detachedRun(run.id, 'wake');
    const w: Wake = {
      run,
      scope: before.scope,
      controller: new AbortController(),
      fence: before.samePark,
      drained: Promise.withResolvers<void>(),
    };
    this.active.set(run.id, w);
    const fail = (error: unknown) => {
      if (
        this.hooks.closing() ||
        (error instanceof PendingTerminalCommit && !(w.cancel && isActionBoundary(error.boundary)))
      ) {
        this.end(w, error);
        return;
      }
      if (w.cancel) {
        void this.cancelStored(w);
        return;
      }
      this.end(w);
      if (!this.hooks.parked(run.id)) return;
      if (error instanceof RecheckParked || error instanceof ElapsedRunDeadline)
        this.hooks.retry(run.id, true);
      else if (
        error instanceof CheckpointPersistenceFailure ||
        (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR')
      )
        this.hooks.retry(run.id, false);
      else this.store.terminalPublications.detachedRun(run.id, 'wake');
    };
    const confirmed = (proof: WakeProof) => {
      if (this.hooks.closing()) {
        this.end(w, stopping());
        return;
      }
      if (!proof()) throw this.store.terminalPublications.detachedRun(run.id, 'wake');
      w.fence = proof.underWriter;
      if (w.cancel) {
        void this.cancelStored(w);
        return;
      }
      this.end(w);
      if (this.hooks.parked(run.id)) this.hooks.queued(run.id);
    };
    try {
      const proof = this.store.runCheckpoints.wakeRun(run, decisions, w.controller.signal);
      if (typeof proof === 'function') confirmed(proof);
      else void proof.then(confirmed).catch(fail);
    } catch (error) {
      fail(error);
    }
  }
  private end(w: Wake, error?: unknown) {
    if (this.active.get(w.run.id) !== w) return;
    this.active.delete(w.run.id);
    this.store.runCheckpoints.release(w.run);
    if (error) w.cancel?.reject(error);
    else w.cancel?.resolve();
    w.drained.resolve();
  }
  private async cancelStored(w: Wake) {
    let backoff = 20;
    try {
      for (;;) {
        if (this.hooks.closing()) throw stopping();
        try {
          const wait = this.store.fileWriter.checkpoint(w.run.owner, () => {
            this.store.terminalPublications.requireConfirmed(w.run.id);
            if (!w.fence()) throw this.store.terminalPublications.detachedRun(w.run.id, 'wake');
            this.hooks.cancelLocked(this.store.run(w.run.id, w.run.owner, w.run.subject));
          });
          if (wait) await wait;
          break;
        } catch (error) {
          if (error instanceof PendingTerminalCommit) {
            w.cancel?.reject(error);
            if (error.boundary !== 'terminal' && !isActionBoundary(error.boundary)) throw error;
            const state = await error.settlement;
            if (state === 'committed' && error.boundary === 'terminal') break;
            if (state === 'stopped') throw error;
          } else if (!isCheckpointUnavailable(error)) throw error;
          await delay(backoff, undefined, { signal: this.stopSignal.signal });
          backoff = Math.min(1000, backoff * 2);
        }
      }
      this.end(w);
    } catch (error) {
      this.end(
        w,
        this.hooks.closing()
          ? stopping()
          : error instanceof PendingTerminalCommit
            ? error
            : this.store.terminalPublications.detachedRun(w.run.id, 'wake'),
      );
    }
  }
}
