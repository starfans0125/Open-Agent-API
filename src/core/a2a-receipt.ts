import { z } from 'zod';
import { AGENT_LIMITS } from './limits.js';

export const A2A_TASK_RECOVERY = 'a2a-task-recovery-v1';
export const A2A_LOOKUP_MS = 5_000;

// Never truncate an identifier that will be used in a subsequent request.
const peerId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f\x7f]+$/u);
export const a2aTaskReceipt = z
  .object({
    adapter: z
      .string()
      .max(64)
      .regex(/^[a-z0-9_-]+$/),
    taskId: peerId,
    contextId: peerId,
    peer: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const a2aReceiptObservation = z
  .object({ receipt: a2aTaskReceipt, invalidated: z.literal(true).optional() })
  .strict();

export const a2aTaskObservation = z
  .object({
    state: z.enum([
      'submitted',
      'working',
      'completed',
      'failed',
      'rejected',
      'canceled',
      'input-required',
      'auth-required',
      'unknown',
    ]),
    text: z.string().min(1).max(AGENT_LIMITS.outputTextChars).optional(),
  })
  .strict()
  .refine((result) => result.text === undefined || result.state === 'completed');

export type A2ATaskReceipt = z.infer<typeof a2aTaskReceipt>;
export type A2AReceiptObservation = z.infer<typeof a2aReceiptObservation>;
export type A2ATaskObservation = z.infer<typeof a2aTaskObservation>;
