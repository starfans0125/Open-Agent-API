import { types } from 'node:util';
import { acquireResponseReader, discardResponseBody } from '../core/response-reader.js';
import { checkAbort } from '../core/util.js';

export type GatewayBody = Buffer | 'too_large' | 'incomplete';
const MAX_BLOCK_GROWTH = 64 * 1024;

/** A transport may reuse a view on its next pull. Pack small reads into owned blocks rather
 * than retaining views, or repeatedly copying all previous bytes as the response grows. */
class OwnedBytes {
  private blocks?: Buffer[];
  private tail?: Buffer;
  private filled = 0;
  private size = 0;
  constructor(
    private readonly maximum: number,
    private hint: number,
  ) {}
  private copyInto(out: Buffer) {
    let off = 0;
    if (this.blocks) {
      for (const b of this.blocks) {
        out.set(b, off);
        off += b.length;
      }
    }
    if (this.tail && this.filled)
      out.set(
        this.filled === this.tail.length ? this.tail : this.tail.subarray(0, this.filled),
        off,
      );
  }
  append(view: Uint8Array): boolean {
    const n = view.byteLength;
    if (n > this.maximum - this.size) return false;
    if (!n) return true;
    const end = this.size + n;
    // Use a declared length only once it is supported by at least half that many observed bytes.
    const useHint = this.hint >= end && this.hint - end <= end;
    if (!this.tail) {
      this.tail = Buffer.allocUnsafeSlow(useHint ? this.hint : n);
      if (useHint) this.hint = 0;
      this.tail.set(view);
      this.size = this.filled = n;
      return true;
    }
    if (useHint) {
      const out = Buffer.allocUnsafeSlow(this.hint);
      this.copyInto(out);
      this.blocks = undefined;
      this.tail = out;
      this.filled = this.size;
      this.hint = 0;
    }
    const room = this.tail.length - this.filled;
    if (n <= room) {
      this.tail.set(view, this.filled);
      this.filled += n;
    } else {
      if (room) this.tail.set(view.subarray(0, room), this.filled);
      (this.blocks ??= []).push(this.tail);
      const rest = n - room,
        growth = Math.min(MAX_BLOCK_GROWTH, this.tail.length * 2);
      this.tail = Buffer.allocUnsafeSlow(
        Math.min(this.maximum - this.size - room, Math.max(rest, growth)),
      );
      this.tail.set(room ? view.subarray(room) : view);
      this.filled = rest;
    }
    this.size = end;
    return true;
  }
  finish(): Buffer {
    if (!this.tail) return Buffer.alloc(0);
    if (!this.blocks && this.filled === this.tail.length) return this.tail;
    // Spare capacity is never exposed through the returned Buffer's backing ArrayBuffer.
    const out = Buffer.allocUnsafeSlow(this.size);
    this.copyInto(out);
    return out;
  }
}

/** Only EOF returns a buffer. The declared length is a refusal or allocation hint, never a receipt. */
export async function readGatewayBytes(
  response: Response,
  signal: AbortSignal,
  maximum: number,
): Promise<GatewayBody> {
  if (signal.aborted) {
    discardResponseBody(response);
    checkAbort(signal);
  }
  const declared = Number(response.headers.get('content-length'));
  if (declared > maximum) {
    discardResponseBody(response);
    return 'too_large';
  }
  if (response.bodyUsed || response.body?.locked) {
    discardResponseBody(response);
    return 'incomplete';
  }
  const owned = acquireResponseReader(response, signal);
  if (!owned) return Buffer.alloc(0);
  const bytes = new OwnedBytes(
    maximum,
    Number.isSafeInteger(declared) && declared > 0 ? declared : 0,
  );
  try {
    checkAbort(signal);
    while (true) {
      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await owned.reader.read();
      } catch {
        checkAbort(signal);
        return 'incomplete';
      }
      checkAbort(signal);
      if (part.done) break;
      const chunk = part.value;
      if (!types.isUint8Array(chunk)) return 'incomplete';
      if (!bytes.append(chunk)) return 'too_large';
    }
    return bytes.finish();
  } finally {
    owned.release();
  }
}
