import { chargeQuoted, JsonByteBudget, stringifyBounded } from '../core/bounded-json.js';
import { TOOL_RESULT_JSON_BYTES as limit } from '../core/limits.js';
import { boundedJson, payloadTooLarge } from '../core/util.js';

export class CallerOutput {
  constructor(readonly output: unknown) {}
}

const containerPrefix = /^[ \t\r\n]*[\[{]/;

function checkToolString(text: string): void {
  // Even a lone surrogate or control character takes at most six encoded bytes per UTF-16 unit.
  if (text.length * 6 + 2 > limit) chargeQuoted(text, new JsonByteBudget(limit, payloadTooLarge));
}

function resultJson(value: unknown): string {
  if (typeof value === 'string') {
    checkToolString(value);
    return JSON.stringify(value);
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean')
    return JSON.stringify(value);
  const encoded = stringifyBounded(value, new JsonByteBudget(limit, payloadTooLarge));
  // An omitted root is not a message. Preserve the native error without calling toJSON again.
  return encoded ?? boundedJson(undefined);
}

/** Caller text stays unquoted unless it parses as a JSON object or array. */
export function toolMessageContent(value: unknown): string {
  if (!(value instanceof CallerOutput)) return resultJson(value);
  const output = value.output;
  if (typeof output !== 'string') return resultJson(output);
  if (containerPrefix.test(output)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(output);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (parsed !== undefined) {
      // Parsed data has a bounded expansion from a small source unless a prototype supplies toJSON.
      if (
        output.length <= 4096 &&
        !('toJSON' in Object.prototype) &&
        !('toJSON' in Array.prototype)
      )
        return boundedJson(parsed, limit);
      return resultJson(parsed);
    }
  }
  checkToolString(output);
  return output;
}
