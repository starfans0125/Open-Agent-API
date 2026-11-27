import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { Fault } from '../core/util.js';

export const OAA_SOURCE_BYTES = 512 * 1024;
const legacyUnits = 512_000;
export const OAA_SOURCE_LIMIT_MESSAGE =
  'OAA source exceeds both the 512 KiB UTF-8 limit and the legacy limit of 512,000 UTF-16 code units.';

export class OaaSourceLimit extends Fault {
  constructor() {
    super('oaa_syntax_error', OAA_SOURCE_LIMIT_MESSAGE);
  }
}

export function fitsOaaSource(source: string): boolean {
  return (
    source.length <= legacyUnits ||
    (source.length <= OAA_SOURCE_BYTES && Buffer.byteLength(source) <= OAA_SOURCE_BYTES)
  );
}

// One decoded UTF-16 unit consumes at most three input bytes, including UTF-8 replacement
// characters. A four-byte scalar consumes two units. This ceiling preserves old sources.
const fileCeiling = Math.max(OAA_SOURCE_BYTES, 3 * legacyUnits);

/** Explicit source paths may be symlinks or pipes; unlike bundle attachments they are not sandbox-relative. */
export async function readOaaSourceFile(filename: string): Promise<string> {
  const file = await open(filename, 'r');
  try {
    const stat = await file.stat();
    if (stat.isFile() && stat.size > fileCeiling) throw new OaaSourceLimit();
    const window = 64 * 1024;
    const block = Buffer.allocUnsafe(
      stat.isFile() ? Math.min(window, Math.max(4096, stat.size + 1)) : window,
    );
    const decoder = new StringDecoder('utf8');
    const groups: string[] = [],
      parts: string[] = [];
    let rawBytes = 0,
      utf8Bytes = 0,
      units = 0;
    for (;;) {
      // Pending UTF-8 may still complete. Read at most one byte beyond what either
      // rule could admit; a short read alone never establishes EOF.
      const remaining = Math.min(
        fileCeiling - rawBytes,
        Math.max(OAA_SOURCE_BYTES - utf8Bytes, 3 * (legacyUnits - units)),
      );
      const { bytesRead } = await file.read(block, 0, Math.min(block.length, remaining + 1), null);
      if (bytesRead > remaining) throw new OaaSourceLimit();
      rawBytes += bytesRead;
      const part = bytesRead ? decoder.write(block.subarray(0, bytesRead)) : decoder.end();
      units += part.length;
      // Replacement characters can expand malformed bytes. Count decoded text, just as
      // the lexer does, without waiting for EOF on a pipe that has already exceeded both limits.
      if (utf8Bytes <= OAA_SOURCE_BYTES) utf8Bytes += Buffer.byteLength(part);
      if (utf8Bytes > OAA_SOURCE_BYTES && units > legacyUnits) throw new OaaSourceLimit();
      if (part) parts.push(part);
      // Short pipe reads should not leave one retained fragment per byte.
      if (parts.length === 64) {
        groups.push(parts.join(''));
        parts.length = 0;
      }
      if (!bytesRead) break;
    }
    return groups.concat(parts).join('');
  } finally {
    await file.close();
  }
}
