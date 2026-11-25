import { z } from 'zod';
import type { Usage } from './contracts.js';
import { Fault } from './util.js';

const tokenCount = z.number().int().nonnegative();
const turnUsage = z
  .object({
    input_tokens: tokenCount,
    output_tokens: tokenCount,
    total_tokens: tokenCount,
  })
  .refine((usage) => usage.input_tokens > 0 || usage.output_tokens > 0 || usage.total_tokens > 0);
const terminalStops = new Set([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
  'cancelled',
]);

export function validatedAcpUsage(raw: unknown): Usage | null {
  const parsed = turnUsage.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** usage_update describes the session, not the cost of the terminal prompt response. */
export function acpPromptUsage(stop: unknown, raw: unknown): Usage | null {
  if (typeof stop !== 'string' || !terminalStops.has(stop) || !raw || typeof raw !== 'object')
    return null;
  const fields = raw as Record<string, unknown>;
  return validatedAcpUsage({
    input_tokens: fields.inputTokens,
    output_tokens: fields.outputTokens,
    total_tokens: fields.totalTokens,
  });
}

/** Internal evidence carried alongside the failure, not a successful turn or stop proof. */
export class AcpAbortUsageFault extends Fault {
  constructor(
    fault: Fault,
    readonly usage: Usage,
  ) {
    super(fault.code, fault.text ?? fault.message, fault.status, fault.uncertain);
  }
}
