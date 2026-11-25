import { abortError, checkAbort, Fault } from '../core/util.js';

type Release = () => void;
type Limits = {
  gateway: number;
  subject: number;
  waiters: number;
  waitMs: number;
  pressureMs?: number;
  retryMs?: number;
  subjectWaiters?: number;
  ownerWaiters?: number;
};
type PressureSource = { stalledSince: () => number | undefined; disconnect: () => void };
type Active = { bytes: number; since: number; source: PressureSource };
type Waiter = {
  owner: string;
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
const WAITERS_PER_SUBJECT = 32;
const WAITERS_PER_OWNER = 96;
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
  private readonly waitingByOwner = new Map<string, number>();
  private readonly active = new Set<Active>();
  private readonly recentStalls = new Map<string, number>();
  private waiting = 0;
  private wakeTimer?: NodeJS.Timeout;
  private wakeAt = Infinity;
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
    owner = subject,
  ): Release | Promise<Release> {
    checkAbort(signal);
    const existing = this.queues.get(subject);
    if (!existing && this.fits(subject, bytes)) {
      const release = this.take(subject, bytes, source);
      if (this.waiting) this.scheduleWake();
      return release;
    }
    // Queue admission is separate from byte admission; direct sends need no wait slot.
    const ownerWaiting = this.waitingByOwner.get(owner) ?? 0;
    if (
      this.waiting >= this.limits.waiters ||
      (existing?.length ?? 0) >= (this.limits.subjectWaiters ?? WAITERS_PER_SUBJECT) ||
      ownerWaiting >= (this.limits.ownerWaiters ?? WAITERS_PER_OWNER)
    )
      throw busy();
    return new Promise((resolve, reject) => {
      const cancel = (error: unknown) => {
        this.remove(subject, waiter);
        reject(error);
        this.dispatch();
        this.scheduleWake();
      };
      const abort = () => cancel(abortError());
      const timeout = setTimeout(() => cancel(busy()), this.limits.waitMs);
      const waiter = {
        owner,
        bytes,
        since: performance.now(),
        source,
        resolve,
        cleanup: () => {
          clearTimeout(timeout);
          signal.removeEventListener('abort', abort);
        },
      };
      if (existing) existing.push(waiter);
      else this.queues.set(subject, [waiter]);
      this.waiting++;
      this.waitingByOwner.set(owner, ownerWaiting + 1);
      signal.addEventListener('abort', abort, { once: true });
      this.scheduleWake();
    });
  }

  private fits(subject: string, bytes: number) {
    // A legitimate singleton can exceed a budget, but cannot share that budget with another frame.
    return (
      this.fitsSubject(subject, bytes) &&
      this.fitsGateway(bytes) &&
      this.coolingUntil(subject, bytes) === undefined
    );
  }
  private fitsSubject(subject: string, bytes: number) {
    const owned = this.heldBySubject.get(subject) ?? 0;
    return owned === 0 || owned + bytes <= this.limits.subject;
  }
  private fitsGateway(bytes: number, held = this.held) {
    return held === 0 || held + bytes <= this.limits.gateway;
  }
  private coolingUntil(subject: string, bytes: number, now = performance.now()) {
    const until = this.recentStalls.get(subject);
    if (until === undefined) return undefined;
    if (until <= now) {
      this.recentStalls.delete(subject);
      return undefined;
    }
    // Keep room for a new ordinary frame only after observed pressure and only near capacity.
    const headroom = Math.min(this.limits.subject, this.limits.gateway);
    if (this.held && this.held + bytes + headroom > this.limits.gateway) return until;
    return undefined;
  }
  private rememberStall(subject: string) {
    this.recentStalls.delete(subject);
    this.recentStalls.set(subject, performance.now() + (this.limits.retryMs ?? 2000));
    if (this.recentStalls.size > DEFAULT_LIMITS.waiters)
      this.recentStalls.delete(this.recentStalls.keys().next().value!);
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
      if (active && this.reclaiming === active) {
        this.reclaiming = undefined;
        this.rememberStall(subject);
      }
      const remaining = this.heldBySubject.get(subject)! - bytes;
      if (remaining) this.heldBySubject.set(subject, remaining);
      else this.heldBySubject.delete(subject);
      this.dispatch();
      this.scheduleWake();
    };
  }

  private remove(subject: string, waiter: Waiter) {
    const queue = this.queues.get(subject)!;
    queue.splice(queue.indexOf(waiter), 1);
    if (!queue.length) this.queues.delete(subject);
    this.waiting--;
    const ownerWaiting = this.waitingByOwner.get(waiter.owner)! - 1;
    if (ownerWaiting) this.waitingByOwner.set(waiter.owner, ownerWaiting);
    else this.waitingByOwner.delete(waiter.owner);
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
  }

  private gatewayWaiter() {
    for (const [subject, queue] of this.queues) {
      const first = queue[0]!;
      if (
        this.fitsSubject(subject, first.bytes) &&
        !this.fitsGateway(first.bytes) &&
        this.coolingUntil(subject, first.bytes) === undefined
      )
        return first;
    }
    return undefined;
  }

  private scheduleWake() {
    const now = performance.now();
    const pressure = this.limits.pressureMs ?? 1500;
    let at =
      !this.reclaiming && this.active.size && this.gatewayWaiter()
        ? now + Math.min(100, pressure)
        : Infinity;
    for (const [subject, queue] of this.queues) {
      const bytes = queue[0]!.bytes;
      const cooled = this.coolingUntil(subject, bytes, now);
      if (cooled !== undefined) at = Math.min(at, cooled);
      else if (this.fitsSubject(subject, bytes) && this.fitsGateway(bytes)) at = now;
    }
    if (!Number.isFinite(at)) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
      this.wakeAt = Infinity;
      return;
    }
    if (this.wakeTimer && this.wakeAt <= at) return;
    clearTimeout(this.wakeTimer);
    this.wakeAt = at;
    this.wakeTimer = setTimeout(
      () => {
        this.wakeTimer = undefined;
        this.wakeAt = Infinity;
        this.dispatch();
        const waiting = this.gatewayWaiter();
        if (!this.reclaiming && waiting && performance.now() - waiting.since >= pressure)
          this.reclaimStalled(waiting, pressure);
        this.scheduleWake();
      },
      Math.max(1, Math.ceil(at - now)),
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
