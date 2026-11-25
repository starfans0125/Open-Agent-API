import { abortError, checkAbort, Fault } from '../core/util.js';

type Release = () => void;
type Limits = { gateway: number; subject: number; waiters: number; waitMs: number };
type Waiter = {
  bytes: number;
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
  private waiting = 0;

  constructor(private readonly limits: Limits = DEFAULT_LIMITS) {}

  usage() {
    return { bytes: this.held, waiting: this.waiting };
  }

  reserve(subject: string, bytes: number, signal: AbortSignal): Release | Promise<Release> {
    checkAbort(signal);
    if (!this.queues.has(subject) && this.fits(subject, bytes)) return this.take(subject, bytes);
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
    });
  }

  private fits(subject: string, bytes: number) {
    const owned = this.heldBySubject.get(subject) ?? 0;
    // A legitimate singleton can exceed a budget, but cannot share that budget with another frame.
    return (
      (owned === 0 || owned + bytes <= this.limits.subject) &&
      (this.held === 0 || this.held + bytes <= this.limits.gateway)
    );
  }

  private take(subject: string, bytes: number): Release {
    this.held += bytes;
    this.heldBySubject.set(subject, (this.heldBySubject.get(subject) ?? 0) + bytes);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held -= bytes;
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
        first.resolve(this.take(subject, first.bytes));
        granted = true;
        break;
      }
      if (!granted) break;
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
