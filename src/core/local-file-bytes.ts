import type { FileHandle } from 'node:fs/promises';
import { constants as bufferLimits } from 'node:buffer';
import { LIMITS } from './limits.js';

const READ_WINDOW = 1024 * 1024;
const MAX_INITIAL_HINT = 8 * READ_WINDOW;

export type FileSizeErrorFactory = (bytesAtLeast: number) => Error | undefined;

function refuseSize(observed: number, budget: number, sizeError?: FileSizeErrorFactory): undefined {
  const error = observed > budget ? sizeError?.(observed) : undefined;
  if (error) throw error;
  return undefined;
}

/** Return bytes only at EOF. A non-regular file, inadmissible size or the first byte over
 * budget refuses the whole read. Only a confirmed byte overflow can select a different
 * size error. The caller owns and closes the descriptor. */
export async function readLocalFileBytes(
  file: FileHandle,
  budget: number,
  sizeError?: FileSizeErrorFactory,
): Promise<Buffer | undefined> {
  const maximum = Math.min(budget, bufferLimits.MAX_LENGTH);
  const stat = await file.stat(),
    size = stat.size;
  if (
    !stat.isFile() ||
    !Number.isSafeInteger(budget) ||
    budget < 0 ||
    !Number.isSafeInteger(size) ||
    size < 0
  )
    return undefined;
  if (size > maximum) return refuseSize(size, budget, sizeError);
  let block = Buffer.allocUnsafeSlow(size <= MAX_INITIAL_HINT ? size : 64 * 1024);
  let largeHint = size > MAX_INITIAL_HINT && size <= LIMITS.maxArtifactExportBytes ? size : 0;
  let full: Buffer[] | undefined;
  let used = 0,
    total = 0;
  const probe = Buffer.allocUnsafe(1);

  for (;;) {
    if (used < block.length) {
      const { bytesRead } = await file.read(
        block,
        used,
        Math.min(block.length - used, READ_WINDOW),
        null,
      );
      if (!bytesRead) break;
      used += bytesRead;
      total += bytesRead;
      continue;
    }

    // Reaching the reported size, even zero or the exact limit, is not EOF.
    if (!(await file.read(probe, 0, 1, null)).bytesRead) break;
    if (total === maximum) return refuseSize(total + 1, budget, sizeError);
    const hint = largeHint;
    largeHint = 0;
    if (hint && (await file.stat()).size === hint) {
      // A large regular file can still use one contiguous result. Read a prefix and
      // recheck the same descriptor first rather than reserving a stale large size.
      const next = Buffer.allocUnsafeSlow(hint);
      block.copy(next, 0, 0, used);
      block = next;
    } else {
      if (block.length) (full ??= []).push(block);
      const growth = Math.min(READ_WINDOW, Math.max(4096, block.length * 2));
      block = Buffer.allocUnsafeSlow(Math.min(maximum - total, growth));
      used = 0;
    }
    block[used++] = probe[0]!;
    total++;
  }
  if (!full && used === block.length) return block;
  // Do not return unfilled bytes or keep a stale size hint alive through a short view.
  const out = Buffer.allocUnsafeSlow(total);
  let offset = 0;
  if (full) for (const part of full) offset += part.copy(out, offset);
  block.copy(out, offset, 0, used);
  return out;
}
