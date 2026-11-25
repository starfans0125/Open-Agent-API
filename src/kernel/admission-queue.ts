type Entry = {
  id: string;
  previous: Entry | undefined;
  next: Entry | undefined;
};

/** A FIFO indexed by run ID, including cancellation and existing-child promotion. */
export class AdmissionQueue implements Iterable<string> {
  private readonly entries = new Map<string, Entry>();
  private first: Entry | undefined;
  private last: Entry | undefined;

  get size(): number {
    return this.entries.size;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  append(id: string): void {
    if (this.entries.has(id)) return;
    const entry: Entry = { id, previous: this.last, next: undefined };
    if (this.last) this.last.next = entry;
    else this.first = entry;
    this.last = entry;
    this.entries.set(id, entry);
  }

  private unlink(entry: Entry): void {
    if (entry.previous) entry.previous.next = entry.next;
    else this.first = entry.next;
    if (entry.next) entry.next.previous = entry.previous;
    else this.last = entry.previous;
    entry.previous = undefined;
    entry.next = undefined;
  }

  remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.unlink(entry);
    this.entries.delete(id);
  }

  take(): string | undefined {
    const entry = this.first;
    if (!entry) return undefined;
    this.unlink(entry);
    this.entries.delete(entry.id);
    return entry.id;
  }

  prioritize(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry === this.first) return;
    this.unlink(entry);
    entry.next = this.first;
    this.first!.previous = entry;
    this.first = entry;
  }

  *[Symbol.iterator](): IterableIterator<string> {
    for (let entry = this.first; entry; entry = entry.next) yield entry.id;
  }
}
