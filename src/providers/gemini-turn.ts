import type { ToolCall } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import type { GeminiCall } from './model-wire.js';
import { StreamedProviderItems } from './provider-state.js';

/** Nothing here is executable until STOP. Truncation may discard even incomplete function arguments. */
export class GeminiTurn {
  private items: StreamedProviderItems | undefined = new StreamedProviderItems('gemini-generate');
  private readonly calls: ToolCall[] = [];
  private readonly ids = new Set<string>();
  private callError?: 'invalid' | 'duplicate';

  append(part: Record<string, unknown>, fn: GeminiCall | undefined, frameBytes?: number): void {
    const id = fn && this.observeId(fn);
    if (!this.items) return;
    if (!this.items.appendOwned(part, frameBytes)) this.calls.length = 0;
    else if (fn && id) this.calls.push({ id, name: fn.name, arguments: fn.args ?? {} });
  }

  private observeId(fn: GeminiCall): string | undefined {
    if (this.callError === 'invalid') return;
    const { name, id, args } = fn;
    if (
      typeof name !== 'string' ||
      !name ||
      (id !== undefined && (typeof id !== 'string' || !id)) ||
      (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args)))
    ) {
      this.refuseCalls('invalid');
      return;
    }
    // Preserve the old STOP validation order: a malformed call wins over a duplicate, then replay limits.
    if (this.callError) return;
    const callId = id ?? `call_${this.ids.size + 1}_${name}`;
    if (this.ids.has(callId)) {
      this.refuseCalls('duplicate');
      return;
    }
    this.ids.add(callId);
    return callId;
  }

  private refuseCalls(reason: 'invalid' | 'duplicate'): void {
    this.callError = reason;
    this.items = undefined;
    this.ids.clear();
    this.calls.length = 0;
  }

  finish() {
    if (this.callError)
      throw new Fault(
        'invalid_model_result',
        this.callError === 'invalid'
          ? 'Gemini returned an invalid function call.'
          : 'Gemini returned duplicate function call IDs.',
        502,
      );
    return { calls: this.calls, items: this.items!.finish() };
  }
}
