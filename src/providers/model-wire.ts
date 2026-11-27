import type { Usage } from '../core/contracts.js';
import { Fault } from '../core/util.js';

/*
 * Provider wire shapes as the native stream decoders read them. Only "is a JSON object" is
 * checked up front (modelObject); each field the decoders rely on is checked where it is read.
 */
export type Wire = Record<string, unknown>;

export function modelFrame<T extends object = Wire>(data: string): T {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    // Malformed JSON is reported as invalid_model_result below.
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as T;
  throw new Fault('invalid_model_result', 'Provider stream contains an invalid JSON object.', 502);
}

export function modelObject<T extends object = Wire>(value: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Fault('invalid_model_result', 'Provider returned a malformed protocol object.', 502);
  return value as T;
}

export function tokenCount(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Fault('invalid_model_result', 'Provider returned an invalid token count.', 502);
  return value;
}

export function modelUsage(
  input: number | undefined,
  output: number | undefined,
  total?: number,
): Usage | null {
  if (input === undefined || output === undefined) return null;
  const count = total ?? input + output;
  if (!Number.isSafeInteger(count) || count < input + output)
    throw new Fault('invalid_model_result', 'Provider returned inconsistent token counts.', 502);
  return { input_tokens: input, output_tokens: output, total_tokens: count };
}

type ChatToolDelta = {
  index?: unknown;
  id?: string;
  function?: { name?: string; arguments?: string };
};
export type ChatChoice = {
  delta?: { content?: unknown; tool_calls?: ChatToolDelta[] };
  finish_reason?: string | null;
};
export type ChatChunk = Wire & {
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  choices?: unknown;
};

export type AnthropicEvent = Wire & {
  type?: string;
  index: number;
  message?: { usage?: Wire };
  content_block?: { type: string; id: string; name: string; text?: string; input?: unknown };
  usage?: Wire;
  error?: Wire;
};
export type AnthropicBlock = Wire & {
  text?: string;
  thinking?: string;
  signature?: string;
  citations?: unknown[];
};
export type AnthropicDelta = Wire & {
  text: string;
  partial_json: string;
  thinking: string;
  stop_reason?: string | null;
};

export type GeminiChunk = Wire & { error?: Wire; promptFeedback?: Wire; usageMetadata?: Wire };
export type GeminiCall = { name: string; id?: string; args?: Record<string, unknown> };
