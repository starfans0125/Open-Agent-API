import { AGENT_IO_LIMITS } from './shared.js';

const MAX_FRAME_BYTES = AGENT_IO_LIMITS.frameBytes;
const RETAIN_FRAGMENT_BYTES = 64 * 1024;
const DIRECT_FRAGMENT_BYTES = 32 * 1024;

/** Complete lines decode from the input chunk; only split lines use the bounded byte buffer. */
export class NdjsonFrameReader {
  private fragment: Buffer | undefined;
  private fragmentLength = 0;
  private blocks: Buffer[] | undefined;
  private length = 0;

  constructor(
    private readonly dispatch: (line: string) => boolean,
    private readonly overflow: () => void,
  ) {}

  get hasPartial(): boolean {
    return this.length !== 0;
  }

  clear(): void {
    this.fragment = undefined;
    this.fragmentLength = 0;
    this.blocks = undefined;
    this.length = 0;
  }

  push(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const total = this.length + end - start;
      if (total > MAX_FRAME_BYTES) {
        this.overflow();
        return;
      }
      let line: string;
      if (newline === -1) {
        this.append(chunk, start, end);
        this.length = total;
        return;
      }
      if (this.length === 0) {
        line = chunk.toString('utf8', start, end);
      } else if (this.blocks) {
        this.flushFragment();
        if (end > start) this.blocks.push(chunk.subarray(start, end));
        line = Buffer.concat(this.blocks, total).toString('utf8');
        this.clear();
      } else {
        if (end > start) this.copyFragment(chunk, start, end);
        line = this.fragment!.toString('utf8', 0, total);
        if (this.fragment!.length > RETAIN_FRAGMENT_BYTES) this.clear();
        else this.length = this.fragmentLength = 0;
      }
      start = end + 1;
      const trimmed = line.trim();
      if (trimmed && !this.dispatch(trimmed)) return;
    }
  }

  private append(chunk: Buffer, start: number, end: number): void {
    // Retain only substantial full reads with bounded backing storage. A tiny tail
    // must not pin a large input chunk or add another object for every read.
    if (
      start === 0 &&
      end === chunk.length &&
      end >= DIRECT_FRAGMENT_BYTES &&
      chunk.buffer.byteLength <= end * 2
    ) {
      this.blocks ??= [];
      this.flushFragment();
      this.blocks.push(chunk);
    } else this.copyFragment(chunk, start, end);
  }

  private flushFragment(): void {
    if (this.fragmentLength) this.blocks!.push(this.fragment!.subarray(0, this.fragmentLength));
    this.fragment = undefined;
    this.fragmentLength = 0;
  }

  private copyFragment(chunk: Buffer, start: number, end: number): void {
    const total = this.fragmentLength + end - start;
    let buffer = this.fragment;
    if (!buffer || total > buffer.length) {
      // A byte-at-a-time stream grows by bytes, not by the number of read fragments.
      const capacity = Math.min(MAX_FRAME_BYTES, Math.max(total, (buffer?.length ?? 512) * 2));
      const grown = Buffer.allocUnsafe(capacity);
      if (this.fragmentLength) buffer!.copy(grown, 0, 0, this.fragmentLength);
      this.fragment = buffer = grown;
    }
    chunk.copy(buffer, this.fragmentLength, start, end);
    this.fragmentLength = total;
  }
}
