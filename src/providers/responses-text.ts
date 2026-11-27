import { AGENT_LIMITS } from '../core/limits.js';
import { Fault } from '../core/util.js';
import type { Wire } from './model-wire.js';

const invalid = (message: string) => new Fault('invalid_model_result', message, 502);
const checkLength = (length: number) => {
  if (length > AGENT_LIMITS.outputTextChars)
    throw new Fault('output_too_large', 'Model output exceeds limit.', 413);
};
const record = (v: unknown): v is Wire => !!v && typeof v === 'object' && !Array.isArray(v);
function partText(p: unknown): string | undefined {
  if (!record(p) || typeof p.type !== 'string') return;
  return p.type !== 'output_text' ? '' : typeof p.text === 'string' ? p.text : undefined;
}
export function responseMessageText(item: unknown): string | undefined {
  if (!record(item) || typeof item.type !== 'string') return;
  // An input-shaped record is not assistant text. Native bridge admission checks its authority.
  if (item.type !== 'message' || (item.role != null && item.role !== 'assistant')) return '';
  if (!Array.isArray(item.content)) return;
  const chunks: string[] = [];
  for (const part of item.content) {
    const projected = partText(part);
    if (projected === undefined) return;
    if (projected) chunks.push(projected);
  }
  return chunks.join('');
}

/** The gateway can append public text, not retract it. Stream a known contiguous prefix;
 * leave interleaved or missing pieces to the authoritative terminal snapshot. */
export class ResponsesText {
  private readonly chunks: string[] = [];
  private length = 0;
  private item = 0;
  private part = 0;
  private itemFrom = 0;
  private partFrom = 0;
  private mode?: 'indexed' | 'flat';
  private held = false;
  private sawText = false;
  constructor(private readonly emit: (s: string) => void) {}
  private matches(text: string | undefined, from: number, exact: boolean) {
    if (text === undefined) return false;
    let offset = 0;
    for (let i = from; i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!;
      if (!text.startsWith(chunk, offset)) return false;
      offset += chunk.length;
    }
    return !exact || offset === text.length;
  }
  observe(e: Wire) {
    if (e.type === 'response.output_text.delta') {
      if (typeof e.delta !== 'string')
        throw invalid('Responses output_text delta must be a string.');
      if (!e.delta) return;
      this.sawText = true;
      if (this.held) return;
      const mode =
        e.output_index === undefined && e.content_index === undefined ? 'flat' : 'indexed';
      if (
        (this.mode && this.mode !== mode) ||
        (mode === 'indexed' &&
          ((e.output_index ?? 0) !== this.item || (e.content_index ?? 0) !== this.part))
      ) {
        this.held = true;
        return;
      }
      this.mode = mode;
      this.length += e.delta.length;
      checkLength(this.length);
      this.chunks.push(e.delta);
      this.emit(e.delta);
      return;
    }
    if (this.held || this.mode === 'flat' || e.output_index !== this.item) return;
    // Item/part completion only establishes ordering for subsequent deltas, never tool authority.
    if (e.type === 'response.output_item.done' && e.item) {
      if (!this.matches(responseMessageText(e.item), this.itemFrom, true)) {
        this.held = true;
        return;
      }
      this.item++;
      this.part = 0;
      this.itemFrom = this.partFrom = this.chunks.length;
    } else if (e.type === 'response.content_part.done' && e.content_index === this.part && e.part) {
      if (!this.matches(partText(e.part), this.partFrom, true)) {
        this.held = true;
        return;
      }
      this.part++;
      this.partFrom = this.chunks.length;
    }
  }
  finish(text: string, truncated: boolean): { text: string; suffix?: string } {
    if (!this.sawText) return { text };
    checkLength(text.length);
    if (this.matches(text, 0, false))
      return text.length > this.length ? { text, suffix: text.slice(this.length) } : { text };
    if (truncated && text.length < this.length) {
      const seen = this.chunks.join('');
      if (seen.startsWith(text)) return { text: seen };
    }
    throw invalid('Responses terminal text conflicts with text already streamed.');
  }
}
