import { constants as bufferLimits } from 'node:buffer';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { chargeJson, JsonByteBudget } from '../core/bounded-json.js';
import type { AgentBundle } from '../core/contracts.js';
import { BUNDLE_LIMITS } from '../core/limits.js';
import { Fault, withLocalReadHandle } from '../core/util.js';
import { validateBundle } from '../lang/bundle.js';

const wire = BUNDLE_LIMITS.serializedBytes;
const layoutFull = new RangeError('No room for the review layout.');

/** Format a validated build result. Canonical base64 is ASCII without JSON escapes,
 * so reserve its exact length and measure just the envelope before materializing a layout. */
export function formatReviewedBundle(bundle: AgentBundle): string {
  const payload = bundle.files.reduce((n, file) => n + file.content.length, 0);
  const envelope = { ...bundle, files: bundle.files.map((file) => ({ ...file, content: '' })) };
  for (const indent of [2, 0] as const) {
    const budget = new JsonByteBudget(wire - payload, () => layoutFull);
    try {
      chargeJson(envelope, budget, indent);
    } catch (error) {
      if (error === layoutFull) continue;
      throw error;
    }
    const text = JSON.stringify(bundle, null, indent),
      size = Buffer.byteLength(text);
    if (size !== wire - budget.remainingBytes)
      throw new Fault('bundle_integrity', 'Bundle changed while formatting the review file.');
    return size === wire ? text : text + '\n';
  }
  throw new Fault('bundle_too_large', 'Bundle exceeds 12 MiB.', 413);
}

// Native two-space output inserts at most one separator per punctuation byte once the
// indentation is removed. The bundle envelope is one level above the agent metadata.
const indentWidth = 2 * (BUNDLE_LIMITS.metadataDepth + 1);
const textLimit = 2 * wire + 1;
// Older builds had to fit in one JS string; extra UTF-8 bytes belong to its compact
// content. Even converting every native LF to CRLF adds at most one more per punctuation.
const sourceLimit = Math.min(
  (indentWidth + 3) * wire + 2,
  bufferLimits.MAX_STRING_LENGTH + 2 * wire + 2,
);
const refused = () =>
  new Fault('invalid_file', 'Reviewed bundle file exceeds its bounded formatting allowance.', 413);

class LegacyIndent {
  private allowance = indentWidth;
  private endedCR = false;

  strip(bytes: Buffer): Buffer {
    const priorCR = this.endedCR;
    this.endedCR = bytes[bytes.length - 1] === 13;
    let src = 0,
      dest = 0;
    while (src < bytes.length) {
      while (this.allowance && src < bytes.length && (bytes[src] === 32 || bytes[src] === 9)) {
        this.allowance--;
        src++;
      }
      if (src === bytes.length) break;
      this.allowance = 0;
      const lf = bytes.indexOf(10, src);
      const crlf = lf === 0 ? priorCR : lf > 0 && bytes[lf - 1] === 13;
      const end = lf < 0 ? bytes.length : lf + (crlf ? 0 : 1);
      if (dest !== src) bytes.copy(bytes, dest, src, end);
      dest += end - src;
      if (lf < 0) break;
      src = lf + 1;
      this.allowance = indentWidth;
    }
    return bytes.subarray(0, dest);
  }
}

async function reviewText(file: FileHandle): Promise<string> {
  const stat = await file.stat();
  if (!stat.isFile())
    throw new Fault('invalid_file', 'Expected a regular reviewed bundle file.', 413);
  if (!Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > sourceLimit) throw refused();
  const window = 1024 * 1024,
    layout = new LegacyIndent(),
    decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let block = Buffer.allocUnsafeSlow(Math.min(window, Math.max(4096, stat.size + 1)));
  const parts: string[] = [];
  let offset = 0,
    filled = 0,
    kept = 0;
  for (;;) {
    const { bytesRead } = await file.read(
      block,
      filled,
      Math.min(block.length - filled, sourceLimit - offset + 1),
      null,
    );
    offset += bytesRead;
    if (offset > sourceLimit) throw refused();
    filled += bytesRead;
    if (bytesRead && filled < block.length) continue;
    if (!bytesRead && offset === filled) return decoder.decode(block.subarray(0, filled));
    if (filled) {
      // Physical newlines cannot appear inside valid JSON strings. Keep a separator
      // at each line break: malformed tokens must not be joined into valid JSON.
      const chunk = layout.strip(block.subarray(0, filled));
      kept += chunk.length;
      if (kept > textLimit) throw refused();
      if (chunk.length) parts.push(decoder.decode(chunk, { stream: true }));
      filled = 0;
    }
    if (!bytesRead) break;
    if (block.length < window) block = Buffer.allocUnsafeSlow(Math.min(window, 2 * block.length));
  }
  parts.push(decoder.decode());
  return parts.join('');
}

export async function readReviewedBundle(selected: string): Promise<AgentBundle> {
  let text: string;
  try {
    text = await withLocalReadHandle(path.dirname(selected), path.basename(selected), reviewText);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    throw new Fault('invalid_manifest', 'Reviewed bundle must be valid UTF-8 JSON.');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Fault('invalid_manifest', 'Reviewed bundle must be valid JSON.');
  }
  return validateBundle(raw);
}
