import type { ModelResult, ToolCall, Usage } from '../core/contracts.js';
import { AGENT_LIMITS } from '../core/limits.js';
import { Fault } from '../core/util.js';
import { readSseStream } from './http-stream.js';
import { parseToolArguments } from './model-tools.js';
import { modelFrame, modelObject, tokenCount, modelUsage, type Wire } from './model-wire.js';

const invalid = (message: string) => new Fault('invalid_model_result', message, 502);
type Result = Pick<ModelResult, 'text' | 'calls' | 'finish'>;
class ChoiceSelection {
  private implicit = false;
  private alternatives = false;
  primary(choices: unknown): Wire | undefined {
    if (choices === undefined) return;
    if (!Array.isArray(choices)) throw invalid('Chat choices must be an array.');
    let zero: Wire | undefined;
    for (const value of choices) {
      const choice = modelObject(value),
        inferred = choice.index === undefined && choices.length === 1,
        index = inferred ? 0 : choice.index;
      if (
        typeof index !== 'number' ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        (index === 0 && zero)
      )
        throw invalid('Chat stream returned an ambiguous choice index.');
      this.implicit ||= inferred;
      this.alternatives ||= index !== 0;
      if (this.implicit && this.alternatives)
        throw invalid('Chat omitted the choice index in a multi-choice stream.');
      if (index === 0) zero = choice;
    }
    return zero;
  }
  checkTrailer(choices: unknown) {
    if (this.implicit && Array.isArray(choices) && choices.length) this.primary(choices);
  }
}
function reported(value: unknown): Usage | null {
  if (value == null) return null;
  const u = modelObject(value);
  return modelUsage(
    tokenCount(u.prompt_tokens),
    tokenCount(u.completion_tokens),
    tokenCount(u.total_tokens),
  );
}

/** Proposals are not executable until the primary choice explicitly ends with tool_calls. */
class ChatTools {
  private readonly slots = new Map<number, { id: string; name: string; args: string }>();
  private readonly ids = new Map<string, number>();
  private fault?: Fault;
  private anonymousSlot = false;
  private inferredId: string | undefined;
  observe(updates: unknown) {
    if (updates == null || this.fault) return;
    try {
      if (!Array.isArray(updates)) throw invalid('Chat tool deltas must be an array.');
      const inChunk = updates.length > 1 ? new Set<number>() : undefined;
      for (const raw of updates) {
        const c = modelObject(raw);
        if ((c.type != null && c.type !== 'function') || (c.id != null && typeof c.id !== 'string'))
          throw invalid('Chat returned an unsupported tool delta.');
        const known = typeof c.id === 'string' && c.id ? this.ids.get(c.id) : undefined;
        const onlySlot =
          updates.length === 1 &&
          (this.slots.size === 0 || (this.slots.size === 1 && this.slots.has(0)));
        const index = c.index === undefined ? (known ?? (onlySlot ? 0 : undefined)) : c.index;
        if (
          typeof index !== 'number' ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          inChunk?.has(index) ||
          (known !== undefined && known !== index)
        )
          throw invalid('Chat returned an ambiguous tool-call index.');
        inChunk?.add(index);
        if (c.index === undefined && known === undefined) {
          if (typeof c.id === 'string' && c.id) this.inferredId = c.id;
          else this.anonymousSlot = true;
        }
        if (c.index === 0 && c.id === this.inferredId) this.inferredId = undefined;
        const slot = this.slots.get(index) ?? { id: '', name: '', args: '' };
        if (typeof c.id === 'string' && c.id) {
          if (slot.id && slot.id !== c.id)
            throw invalid('Chat changed a tool-call ID within a slot.');
          slot.id = c.id;
          this.ids.set(c.id, index);
        }
        if (c.function != null) {
          const f = modelObject(c.function);
          if (
            (f.name != null && typeof f.name !== 'string') ||
            (f.arguments != null && typeof f.arguments !== 'string')
          )
            throw invalid('Chat returned malformed function fragments.');
          const name = f.name ?? '',
            args = f.arguments ?? '';
          if (slot.name.length + name.length > 64)
            throw invalid('Chat returned an invalid function name.');
          if (slot.args.length + args.length > 1_048_576)
            throw new Fault('tool_arguments_too_large', 'Model tool arguments exceed limit.', 502);
          slot.name += name;
          slot.args += args;
        }
        this.slots.set(index, slot);
      }
    } catch (e) {
      if (!(e instanceof Fault)) throw e;
      // length can legitimately cut a call mid-fragment. Keep the refusal, not its payload.
      this.fault = e;
      this.slots.clear();
      this.ids.clear();
    }
  }
  finish(reason: unknown, text: string): Result {
    if (typeof reason !== 'string') throw invalid('Chat returned an invalid finish reason.');
    if (reason === 'length') return { text, calls: [], finish: 'length' };
    if (reason !== 'stop' && reason !== 'tool_calls')
      throw new Fault('upstream_incomplete', `Upstream finish reason: ${reason.slice(0, 80)}`, 502);
    if (this.fault) throw this.fault;
    if ((reason === 'tool_calls') !== !!this.slots.size)
      throw invalid('Chat finish reason does not confirm its tool proposals.');
    if (this.slots.size > 1 && (this.anonymousSlot || this.inferredId !== undefined))
      throw invalid('Chat omitted the identity of a parallel function fragment.');
    const calls: ToolCall[] = [];
    for (let index = 0; index < this.slots.size; index++) {
      const s = this.slots.get(index);
      if (!s?.id || !s.name) throw invalid('Chat ended with an incomplete function call.');
      calls.push({ id: s.id, name: s.name, arguments: parseToolArguments(s.name, s.args) });
    }
    return { text, calls, finish: reason };
  }
}

const USAGE_GRACE_MS = 2000;
export async function readChatTurn(
  response: Response,
  signal: AbortSignal,
  delta: (s: string) => void,
  requestUsage: boolean,
  timeoutMs: number,
): Promise<ModelResult> {
  let id: string | undefined,
    text = '',
    sealed: Result | undefined,
    usage: Usage | null = null;
  let tools: ChatTools | undefined = new ChatTools();
  const selection = new ChoiceSelection();
  const tail = new AbortController(),
    reading = AbortSignal.any([signal, tail.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for await (const frame of readSseStream(response, reading)) {
      if (frame.data === '[DONE]') break;
      if (!frame.data) continue;
      const chunk = modelFrame(frame.data);
      if (chunk.error || frame.event === 'error') {
        if (sealed)
          throw new Fault(
            'upstream_incomplete',
            'Chat reported a failure after finishing the selected choice.',
            502,
          );
        throw new Fault('upstream_failed', 'Model provider returned HTTP unknown.', 502);
      }
      if (chunk.id !== undefined) {
        if (typeof chunk.id !== 'string' || !chunk.id || (id !== undefined && chunk.id !== id))
          throw invalid('Chat stream changed completion identity.');
        id = chunk.id;
      }
      if (!tools) {
        // Only a request-level accounting trailer can add evidence after the choice finished.
        selection.checkTrailer(chunk.choices);
        if (
          chunk.choices === undefined ||
          (Array.isArray(chunk.choices) && chunk.choices.length === 0)
        ) {
          usage = reported(chunk.usage);
          if (usage) break;
        }
        continue;
      }
      const selected = selection.primary(chunk.choices);
      if (!selected) continue;
      const d = selected.delta == null ? undefined : modelObject(selected.delta);
      if (d?.content != null) {
        if (typeof d.content !== 'string') throw invalid('Chat text delta must be a string.');
        if (d.content) {
          if (text.length + d.content.length > AGENT_LIMITS.outputTextChars)
            throw new Fault('output_too_large', 'Model output exceeds limit.', 413);
          text += d.content;
          delta(d.content);
        }
      }
      tools.observe(d?.tool_calls);
      if (selected.finish_reason == null || selected.finish_reason === '') continue;
      sealed = tools.finish(selected.finish_reason, text);
      tools = undefined;
      usage = reported(chunk.usage);
      if (usage || !requestUsage) break;
      timer = setTimeout(() => tail.abort(), Math.min(timeoutMs, USAGE_GRACE_MS));
    }
  } catch (error) {
    // Losing an optional trailer cannot turn a confirmed choice into a second model call.
    if (
      !sealed ||
      signal.aborted ||
      !(
        error instanceof TypeError ||
        (tail.signal.aborted && error instanceof Fault && error.code === 'cancelled')
      )
    )
      throw error;
  } finally {
    clearTimeout(timer);
  }
  if (!sealed) throw new Fault('upstream_truncated', 'Upstream ended without finish_reason.', 502);
  return { ...sealed, usage };
}
