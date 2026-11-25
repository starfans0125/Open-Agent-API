import { abortError, checkAbort, Fault } from '../core/util.js';

type Release = () => void;
type Limits = {
  gateway: number;
  subject: number;
  waiters: number;
  waitMs: number;
  pressureMs?: number;
};
type PressureSource = { stalledSince: () => number | undefined; disconnect: () => void };
type Active = { bytes: number; since: number; source: PressureSource };
type Waiter = {
  bytes: number;
  since: number;
  source?: PressureSource;
  resolve: (release: Release) => void;
  cleanup: () => void;
};

const DEFAULT_LIMITS: Limits = {
  gateway: 32 * 1024 * 1024,
  subject: 8 * 1024 * 1024,
  waiters: 128,
  waitMs: 5000,
};
const busy = () =>
  new Fault(
    'too_many_streams',
    'Replay byte capacity is busy. Reconnect from the last complete event.',
    429,
  );

/** Budget stored payload bytes for large replay writes, not all process or TCP memory. */
export class ReplayBudget {
  private held = 0;
  private readonly heldBySubject = new Map<string, number>();
  private readonly queues = new Map<string, Waiter[]>();
  private readonly active = new Set<Active>();
  private waiting = 0;
  private pressureTimer?: NodeJS.Timeout;
  private reclaiming?: Active;

  constructor(private readonly limits: Limits = DEFAULT_LIMITS) {}

  usage() {
    return { bytes: this.held, waiting: this.waiting };
  }

  reserve(
    subject: string,
    bytes: number,
    signal: AbortSignal,
    source?: PressureSource,
  ): Release | Promise<Release> {
    checkAbort(signal);
    if (!this.queues.has(subject) && this.fits(subject, bytes))
      return this.take(subject, bytes, source);
    if (this.waiting >= this.limits.waiters) throw busy();
    return new Promise((resolve, reject) => {
      const cancel = (error: unknown) => {
        this.remove(subject, waiter);
        reject(error);
        this.dispatch();
      };
      const abort = () => cancel(abortError());
      const timeout = setTimeout(() => cancel(busy()), this.limits.waitMs);
      const waiter = {
        bytes,
        since: performance.now(),
        source,
        resolve,
        cleanup: () => {
          clearTimeout(timeout);
          signal.removeEventListener('abort', abort);
        },
      };
      const queue = this.queues.get(subject);
      if (queue) queue.push(waiter);
      else this.queues.set(subject, [waiter]);
      this.waiting++;
      signal.addEventListener('abort', abort, { once: true });
      this.schedulePressure();
    });
  }

  private fits(subject: string, bytes: number) {
    // A legitimate singleton can exceed a budget, but cannot share that budget with another frame.
    return this.fitsSubject(subject, bytes) && this.fitsGateway(bytes);
  }
  private fitsSubject(subject: string, bytes: number) {
    const owned = this.heldBySubject.get(subject) ?? 0;
    return owned === 0 || owned + bytes <= this.limits.subject;
  }
  private fitsGateway(bytes: number, held = this.held) {
    return held === 0 || held + bytes <= this.limits.gateway;
  }

  private take(subject: string, bytes: number, source?: PressureSource): Release {
    this.held += bytes;
    this.heldBySubject.set(subject, (this.heldBySubject.get(subject) ?? 0) + bytes);
    const active = source ? { bytes, since: performance.now(), source } : undefined;
    if (active) this.active.add(active);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held -= bytes;
      if (active) this.active.delete(active);
      if (this.reclaiming === active) this.reclaiming = undefined;
      const remaining = this.heldBySubject.get(subject)! - bytes;
      if (remaining) this.heldBySubject.set(subject, remaining);
      else this.heldBySubject.delete(subject);
      this.dispatch();
    };
  }

  private remove(subject: string, waiter: Waiter) {
    const queue = this.queues.get(subject)!;
    queue.splice(queue.indexOf(waiter), 1);
    if (!queue.length) this.queues.delete(subject);
    this.waiting--;
    waiter.cleanup();
  }

  private dispatch() {
    while (this.waiting) {
      let granted = false;
      for (const [subject, queue] of this.queues) {
        const first = queue[0]!;
        if (!this.fits(subject, first.bytes)) continue;
        this.remove(subject, first);
        if (queue.length) {
          this.queues.delete(subject);
          this.queues.set(subject, queue);
        }
        first.resolve(this.take(subject, first.bytes, first.source));
        granted = true;
        break;
      }
      if (!granted) break;
    }
    this.schedulePressure();
  }

  private gatewayWaiter() {
    for (const [subject, queue] of this.queues) {
      const first = queue[0]!;
      if (this.fitsSubject(subject, first.bytes) && !this.fitsGateway(first.bytes)) return first;
    }
    return undefined;
  }

  private schedulePressure() {
    if (this.reclaiming || !this.active.size || !this.gatewayWaiter()) {
      clearTimeout(this.pressureTimer);
      this.pressureTimer = undefined;
      return;
    }
    if (this.pressureTimer) return;
    const delay = this.limits.pressureMs ?? 1500;
    this.pressureTimer = setTimeout(
      () => {
        this.pressureTimer = undefined;
        const waiting = this.gatewayWaiter();
        if (waiting && performance.now() - waiting.since >= delay)
          this.reclaimStalled(waiting, delay);
        this.schedulePressure();
      },
      Math.min(100, delay),
    ).unref();
  }

  private reclaimStalled(waiting: Waiter, delay: number) {
    const cutoff = performance.now() - delay;
    let best: { active: Active; since: number; fits: boolean } | undefined;
    for (const active of this.active) {
      const stalled = active.source.stalledSince();
      if (stalled === undefined) continue;
      const since = Math.max(stalled, active.since);
      if (since > cutoff) continue;
      const fits = this.fitsGateway(waiting.bytes, this.held - active.bytes);
      if (
        !best ||
        (fits && !best.fits) ||
        (fits === best.fits && (fits ? since < best.since : active.bytes > best.active.bytes))
      )
        best = { active, since, fits };
    }
    if (!best) return;
    // Do not free a byte or interrupt another transport until this one's close releases its lease.
    this.reclaiming = best.active;
    try {
      best.active.source.disconnect();
    } catch {
      // A failed transport hook is not a release and must not block other candidates.
      this.active.delete(best.active);
      this.reclaiming = undefined;
    }
  }
}

const budgets = new WeakMap<object, ReplayBudget>();
export function replayBudget(store: object) {
  let budget = budgets.get(store);
  if (!budget) {
    budget = new ReplayBudget();
    budgets.set(store, budget);
  }
  return budget;
}
