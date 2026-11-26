import { Fault, RetryLaterFault } from '../core/util.js';

const WINDOW_MS = 60_000;
const SWEEP_PAGE = 128;
type Window = { expires: number; collectAfter: number; count: number };
type Sweep = { entries: MapIterator<[string, Window]>; remaining: number };

export class KeyRateLimits {
  private readonly windows = new Map<string, Window>();
  private timer?: NodeJS.Timeout;
  private sweep?: Sweep;
  private closed = false;

  consume(hash: string, limit: number): void {
    if (this.closed) throw new Fault('shutting_down', 'Gateway is shutting down.', 503);
    const now = Date.now();
    let window = this.windows.get(hash);
    if (!window || window.expires <= now) {
      window = { expires: now + WINDOW_MS, collectAfter: performance.now() + WINDOW_MS, count: 0 };
      this.windows.set(hash, window);
      this.schedule(WINDOW_MS);
    }
    if (++window.count > limit)
      throw new RetryLaterFault(
        'rate_limited',
        'API key request rate exceeded.',
        429,
        Math.max(1, Math.ceil((window.expires - now) / 1000)),
      );
  }

  forget(hash: string): void {
    this.windows.delete(hash);
    if (!this.windows.size) this.stopSweep();
  }

  private schedule(delay: number): void {
    if (this.closed || this.timer || !this.windows.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.collect();
    }, delay).unref();
  }

  private collect(): void {
    if (this.closed || !this.windows.size) return;
    const sweep = (this.sweep ??= {
      entries: this.windows.entries(),
      remaining: this.windows.size,
    });
    const wall = Date.now();
    const elapsed = performance.now();
    const until = elapsed + 2;
    // Capture a finite pass; keys created during a sweep cannot extend it indefinitely.
    for (let n = 0; sweep.remaining && n < SWEEP_PAGE; n++) {
      const next = sweep.entries.next();
      if (next.done) {
        sweep.remaining = 0;
        break;
      }
      sweep.remaining--;
      const [hash, window] = next.value;
      // A wall-clock jump alone must not make an unused live window collectible.
      if (window.expires <= wall && window.collectAfter <= elapsed) this.windows.delete(hash);
      if (performance.now() >= until) break;
    }
    if (!sweep.remaining || !this.windows.size) this.sweep = undefined;
    this.schedule(this.sweep ? 1 : WINDOW_MS);
  }

  private stopSweep(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.sweep = undefined;
  }

  close(): void {
    this.closed = true;
    this.windows.clear();
    this.stopSweep();
  }
}
