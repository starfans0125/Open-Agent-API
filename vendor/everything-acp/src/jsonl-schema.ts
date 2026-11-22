import { z } from 'zod';
import { pointerSchema } from './syntax.js';

const primitive = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const eventMatch = z.record(pointerSchema, primitive).refine(value => Object.keys(value).length > 0, 'Event matches must not be empty');
const textRule = z.object({ match: eventMatch, path: pointerSchema }).strict();
const toolRule = z.object({ match: eventMatch, idPath: pointerSchema, namePath: pointerSchema, inputPath: pointerSchema.optional() }).strict();
const stopRule = z.object({ match: eventMatch, stopReason: z.enum(['end_turn', 'cancelled', 'refusal', 'max_tokens', 'max_turn_requests']).default('end_turn') }).strict();

export const jsonlFields = {
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  initialize: z.object({ message: z.record(z.string(), z.unknown()), ready: eventMatch }).strict().optional(),
  request: z.record(z.string(), z.unknown()),
  cancel: z.record(z.string(), z.unknown()).optional(),
  events: z.object({
    start: eventMatch.optional(),
    text: z.array(textRule).min(1),
    done: z.array(stopRule).min(1),
    stop: z.array(stopRule).default([]),
    halt: z.array(z.object({ match: eventMatch, stopReason: z.enum(['max_tokens', 'max_turn_requests', 'refusal', 'cancelled']) }).strict()).default([]),
    error: z.array(z.object({ match: eventMatch, message: z.string().default('Backend reported a failure event.') }).strict()).default([]),
    toolStart: toolRule.optional(),
    toolEnd: z.object({ match: eventMatch, idPath: pointerSchema, outputPath: pointerSchema.optional(), errorPath: pointerSchema.optional() }).strict().optional(),
  }).strict(),
};
