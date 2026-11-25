import { LIMITS } from '../core/limits.js';
import type { Projection } from './output.js';

const CACHE_BYTES = 16 * 1024 * 1024;
type Entry = { projection: Projection; bytes: number };
const group = () => ({ entries: new Map<string, Entry>(), bytes: 0 });
type Group = ReturnType<typeof group>;

function weight(id: string, projection: Projection) {
  // Count UTF-16 code units and estimate object overhead without scanning the output text.
  let bytes = 128 + 2 * (id.length + projection.baseline.length);
  for (const m of projection.messages) {
    if (typeof m?.id !== 'string' || typeof m.text !== 'string') return Infinity;
    bytes += 64 + 2 * (m.id.length + m.text.length);
  }
  return bytes;
}

/** Bound retained projections and protect writers from churn in completed-run reads. */
export class OutputProjectionCache {
  private readonly writers = group();
  private readonly readers = group();

  constructor(
    private readonly maxBytes = CACHE_BYTES,
    private readonly maxEntries: number = LIMITS.projectionCacheRuns,
  ) {}

  get(id: string): Projection | undefined {
    const { entries } = this.writers.entries.has(id) ? this.writers : this.readers;
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    entries.set(id, entry);
    return entry.projection;
  }

  set(id: string, projection: Projection, writing = false): void {
    this.delete(id);
    const bytes = weight(id, projection);
    const { readers, writers } = this;
    // A cache miss during a read cannot displace a producer's working projection.
    if (
      this.maxEntries < 1 ||
      bytes > this.maxBytes ||
      (!writing &&
        (writers.entries.size >= this.maxEntries || writers.bytes + bytes > this.maxBytes))
    )
      return;
    while (
      readers.bytes + writers.bytes + bytes > this.maxBytes ||
      readers.entries.size + writers.entries.size >= this.maxEntries
    ) {
      const oldest = readers.entries.size ? readers : writers;
      this.remove(oldest, oldest.entries.keys().next().value!);
    }
    const target = writing ? writers : readers;
    target.entries.set(id, { projection, bytes });
    target.bytes += bytes;
  }

  private remove(pool: Group, id: string) {
    const entry = pool.entries.get(id);
    if (!entry) return;
    pool.entries.delete(id);
    pool.bytes -= entry.bytes;
  }

  delete(id: string): void {
    this.remove(this.writers, id);
    this.remove(this.readers, id);
  }

  clear(): void {
    for (const pool of [this.writers, this.readers]) {
      pool.entries.clear();
      pool.bytes = 0;
    }
  }
}
