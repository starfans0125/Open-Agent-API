import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { Fault, RetryLaterFault } from '../core/util.js';
import { isWriteContended, isWriteUnavailable } from './checkpoint.js';
import { tryBeginWrite } from './write-lock.js';

export type UploadGuard = (() => void) & { onDisconnect?: (notify: () => void) => () => void };
type WaitOptions = { until?: number; onWait?: () => void; promptProbe?: true };
const PROBE_START_MS = 10;
const PROBE_MAX_MS = 100;
const PROMPT_PROBE_MS = 25;
const PROMPT_WINDOW_MS = 250;
const stopping = () => new Fault('shutting_down', 'File storage is shutting down.', 503);
const busy = () =>
  new RetryLaterFault(
    'upload_busy',
    'File storage could not admit this upload within its wait budget.',
    503,
    1,
  );
/** Capacity for buffered callers, not a limit on total process memory or on durable files. */
export class UploadWaitBudget {
  private waiting = new Set<{ owner: string; bytes: number }>();
  constructor(
    private readonly unavailable: () => Fault = busy,
    private readonly allowLargeAlone = false,
  ) {}
  take(owner: string, bytes: number) {
    let all = bytes,
      own = bytes,
      n = 1;
    for (const w of this.waiting) {
      all += w.bytes;
      if (w.owner === owner) {
        own += w.bytes;
        n++;
      }
    }
    const alone = this.allowLargeAlone && this.waiting.size === 0;
    if (
      this.waiting.size >= 64 ||
      n > 8 ||
      (!alone && (all > 64 * 1024 ** 2 || own > 32 * 1024 ** 2))
    )
      throw this.unavailable();
    const held = { owner, bytes };
    this.waiting.add(held);
    return () => this.waiting.delete(held);
  }
}

type Waiter = {
  owner: string;
  checkpoint: boolean;
  promptProbe: boolean;
  admitted?: boolean;
  until: number;
  unavailable: () => Fault;
  guard?: UploadGuard;
  write: () => void;
  reject: (error: unknown) => void;
  release: () => void;
  unsubscribe?: () => void;
};

const artifactBusy = () =>
  new Fault(
    'persistence_failed',
    'Could not acquire the writer to publish the completed artifacts.',
    500,
    true,
  );
const preparationBusy = () =>
  new Fault(
    'persistence_failed',
    'The step could not acquire the writer before dispatch. No work was sent.',
    500,
  );

/** All file admissions here share one probe and owner rotation. Staged outputs have
 * a separate waiter budget: they do not consume the buffered upload slots. */
export class FileWriter {
  private budget = new UploadWaitBudget();
  private staged = new UploadWaitBudget(artifactBusy, true);
  private owners = new Map<string, Set<Waiter>>();
  private stopped = false;
  private checkpointsStopped = false;
  private timeout?: StatementSync;
  private timer?: NodeJS.Timeout;
  private wakeAt = Infinity;
  private contention?: { since: number; last: number; normalAt: number };
  private backoff = PROBE_START_MS;
  private promptWaiters = 0;
  constructor(private db: DatabaseSync) {}

  close() {
    this.stopped = true;
    for (const group of this.owners.values()) for (const w of group) this.refuse(w, stopping());
    this.timeout = undefined;
  }
  stopCheckpoints() {
    this.checkpointsStopped = true;
    for (const group of this.owners.values())
      for (const w of group) if (w.checkpoint) this.refuse(w, stopping());
  }

  private policy() {
    return Number((this.timeout ??= this.db.prepare('PRAGMA busy_timeout')).get()!.timeout);
  }

  private acquire(timeout: number) {
    if (this.db.isTransaction)
      throw new Fault('persistence_failed', 'An upload cannot use another transaction.', 500);
    try {
      tryBeginWrite(this.db, timeout);
      return true;
    } catch (error) {
      if (!this.db.isTransaction && isWriteContended(error)) return false;
      throw error;
    }
  }

  private write<T>(work: () => T, confirm?: () => boolean): T {
    try {
      const result = work();
      try {
        this.db.exec('COMMIT');
      } catch (error) {
        if (this.db.isTransaction || !isWriteUnavailable(error) || !confirm?.()) throw error;
      }
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private remove(w: Waiter, rotate = false) {
    const group = this.owners.get(w.owner);
    if (!group?.delete(w)) return false;
    if (w.promptProbe) this.promptWaiters--;
    if (!group.size || rotate) {
      this.owners.delete(w.owner);
      if (group.size) this.owners.set(w.owner, group);
    }
    w.release();
    w.unsubscribe?.();
    if (!this.owners.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.wakeAt = Infinity;
      this.resetProbe();
    }
    return true;
  }

  private refuse(w: Waiter, error: unknown) {
    if (!w.admitted && this.remove(w)) w.reject(error);
  }

  private resetProbe() {
    this.contention = undefined;
    this.backoff = PROBE_START_MS;
  }

  private blocked() {
    const now = performance.now();
    this.contention = {
      since: this.contention?.since ?? now,
      last: now,
      normalAt: now + this.backoff,
    };
    this.backoff = Math.min(PROBE_MAX_MS, this.backoff * 2);
  }

  private nextProbeAt() {
    const contention = this.contention;
    if (!contention) return 0;
    // One shorter shared probe cadence per busy period, without moving any owner in the queue.
    const promptAt = contention.last + PROMPT_PROBE_MS;
    return this.promptWaiters && promptAt <= contention.since + PROMPT_WINDOW_MS
      ? Math.min(promptAt, contention.normalAt)
      : contention.normalAt;
  }

  private schedule() {
    if (!this.owners.size) return;
    let at = this.nextProbeAt();
    for (const group of this.owners.values()) for (const w of group) at = Math.min(at, w.until);
    if (this.timer && this.wakeAt <= at) return;
    clearTimeout(this.timer);
    this.wakeAt = at;
    this.timer = setTimeout(() => this.pump(), Math.max(0, Math.ceil(at - performance.now())));
  }

  private pump() {
    this.timer = undefined;
    this.wakeAt = Infinity;
    // Release expired/revoked callers even when a different owner is at the head.
    for (const group of this.owners.values())
      for (const w of group) {
        if (w.checkpoint && !w.guard) continue;
        try {
          w.guard?.();
          if (performance.now() >= w.until) throw w.unavailable();
        } catch (error) {
          this.refuse(w, error);
        }
      }
    const slice = performance.now() + 4;
    while (this.owners.size && performance.now() >= this.nextProbeAt()) {
      const group = this.owners.values().next().value!;
      const w = group.values().next().value!;
      let granted = false;
      try {
        w.guard?.();
        if (!group.has(w)) continue;
        if (performance.now() >= w.until) throw w.unavailable();
        if (!this.acquire(this.policy())) {
          this.blocked();
          break;
        }
        this.resetProbe();
        granted = true;
        // A post-COMMIT observer may synchronously close the writer. Its own admission is no longer cancellable.
        w.admitted = true;
        w.write();
      } catch (error) {
        w.reject(error);
      }
      this.remove(w, granted);
      if (performance.now() >= slice) break;
    }
    this.schedule();
  }

  async run<T>(
    owner: string,
    bytes: number,
    guard: UploadGuard | undefined,
    work: () => T,
    confirm?: () => boolean,
  ): Promise<T> {
    return this.locked(owner, bytes, guard, () => this.write(work, confirm), this.budget, busy);
  }

  /** The publication owns COMMIT and readback. It must not yield with the lock held. */
  publish(
    owner: string,
    retainedBytes: number,
    guard: UploadGuard | undefined,
    finish: () => undefined,
  ): void | Promise<void> {
    const reject = (error: unknown): never => {
      if (error instanceof Fault) {
        error.uncertain = true;
        throw error;
      }
      throw new Fault(
        'persistence_failed',
        'Could not persist the completed artifacts.',
        500,
        true,
      );
    };
    try {
      const wait = this.locked(owner, retainedBytes, guard, finish, this.staged, artifactBusy);
      return wait?.catch(reject);
    } catch (error) {
      reject(error);
    }
  }

  private locked<T>(
    owner: string,
    bytes: number,
    guard: UploadGuard | undefined,
    finish: () => T,
    budget: UploadWaitBudget | undefined,
    unavailable: () => Fault,
    options?: WaitOptions,
  ): T | Promise<T> {
    if (this.stopped) throw stopping();
    if (this.db.isTransaction)
      throw new Fault('persistence_failed', 'An upload cannot use another transaction.', 500);
    guard?.();
    const timeout = this.policy(),
      until = Math.min(
        options?.until ?? Infinity,
        budget || guard ? performance.now() + Math.min(5000, timeout) : Infinity,
      );
    if (!this.owners.size) {
      if (this.acquire(timeout)) return finish();
      this.resetProbe();
      this.blocked();
    }
    if (performance.now() >= until) throw unavailable();
    // Capture queued intent before exposing a waiter. A failed capture must leave no runnable job.
    options?.onWait?.();
    const release = budget?.take(owner, bytes) ?? (() => {});
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const w: Waiter = {
      owner,
      checkpoint: !budget,
      promptProbe: options?.promptProbe === true,
      until,
      unavailable,
      guard,
      release,
      reject,
      write: () => resolve(finish()),
    };
    let group = this.owners.get(owner);
    if (!group) this.owners.set(owner, (group = new Set()));
    group.add(w);
    if (w.promptProbe) this.promptWaiters++;
    try {
      const unsubscribe = guard?.onDisconnect?.(() => {
        try {
          guard();
        } catch (error) {
          this.refuse(w, error);
        }
      });
      if (group.has(w)) w.unsubscribe = unsubscribe;
      else unsubscribe?.(); // Some event sources notify during subscription.
    } catch (error) {
      this.refuse(w, error);
    }
    if (!this.timer || until < this.wakeAt || w.promptProbe) this.schedule();
    return promise;
  }

  /** The result already owns its run/tool slot. Do not discard it for an upload budget
   * or retry the effect. Wait only for BEGIN; shutdown rejects any remaining admissions. */
  checkpoint(owner: string, finish: () => undefined, options?: WaitOptions): void | Promise<void> {
    return this.kernelWrite(owner, undefined, finish, options);
  }

  /** Bounded acquisition for a guarded checkpoint. Cancellation or expiry abandons the waiter. */
  prepare(
    owner: string,
    guard: UploadGuard,
    finish: () => undefined,
    options?: WaitOptions,
  ): void | Promise<void> {
    return this.kernelWrite(owner, guard, finish, options);
  }
  private kernelWrite(
    owner: string,
    guard: UploadGuard | undefined,
    finish: () => undefined,
    options?: WaitOptions,
  ): void | Promise<void> {
    if (this.checkpointsStopped) throw stopping();
    return this.locked(
      owner,
      0,
      guard,
      () => {
        try {
          finish();
        } catch (error) {
          if (this.db.isTransaction) this.db.exec('ROLLBACK');
          throw error;
        }
      },
      undefined,
      preparationBusy,
      options,
    );
  }
}
