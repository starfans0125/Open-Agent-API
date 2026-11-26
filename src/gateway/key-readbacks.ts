import type { Store } from '../store/store.js';
import { withoutSqliteBusyWait } from '../store/write-lock.js';

const FIRST_WAIT = 100;
const MAX_WAIT = 5000;
const READS_PER_SLICE = 16;

/** One bounded readback queue. An unresolved ticket is never discarded to make room. */
export class KeyReadbacks<T> {
  private readonly pending = new Map<string, T>();
  private timer?: NodeJS.Timeout;
  private remaining = 0;
  private backoff = FIRST_WAIT;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly resolve: (ticket: T) => boolean,
  ) {}

  get(id: string): T | undefined {
    return this.pending.get(id);
  }
  has(id: string): boolean {
    return this.pending.has(id);
  }

  add(id: string, ticket: T): void {
    this.pending.set(id, ticket);
    this.schedule(FIRST_WAIT);
  }

  private schedule(delay: number): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => this.tick(), delay).unref();
  }

  private tick(): void {
    this.timer = undefined;
    if (this.closed || !this.pending.size) return;
    if (!this.store.db.isTransaction) {
      try {
        withoutSqliteBusyWait(this.store.db, () => this.slice());
      } catch {
        // The next pass can retry readback after the connection becomes usable again.
        this.remaining = 0;
      }
    } else this.remaining = 0;
    if (!this.pending.size) {
      this.remaining = 0;
      this.backoff = FIRST_WAIT;
    } else if (this.remaining) this.schedule(1);
    else {
      this.backoff = Math.min(MAX_WAIT, this.backoff * 2);
      this.schedule(this.backoff);
    }
  }

  private slice(): void {
    if (!this.remaining) this.remaining = this.pending.size;
    const until = performance.now() + 4;
    for (let i = 0; i < READS_PER_SLICE && this.remaining && this.pending.size; i++) {
      const [id, ticket] = this.pending.entries().next().value!;
      const resolved = this.resolve(ticket);
      this.pending.delete(id);
      if (resolved) this.backoff = FIRST_WAIT;
      else this.pending.set(id, ticket);
      this.remaining--;
      if (performance.now() >= until) break;
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }
}
