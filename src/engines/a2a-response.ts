import { a2aPeerId } from '../core/a2a-receipt.js';
import { Fault } from '../core/util.js';
import { bounded, record } from './shared.js';

type Json = Record<string, unknown>;

export const invalidA2AReply = (reason: string) => new Fault('invalid_protocol', reason, 502);

export function matchingA2AReply(raw: unknown, requestId: string): Json {
  const reply = record(raw);
  if (reply.jsonrpc !== '2.0' || reply.id !== requestId)
    throw invalidA2AReply('A2A reply did not match the original JSON-RPC request.');
  if (Object.hasOwn(reply, 'error') === Object.hasOwn(reply, 'result'))
    throw invalidA2AReply('A2A reply must contain either a result or an error.');
  return reply;
}

export function exactA2APeerId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const id = a2aPeerId.safeParse(value);
  if (!id.success) throw invalidA2AReply('A2A task or context identifier is invalid.');
  return id.data;
}

/** `TASK_STATE_INPUT_REQUIRED` (1.0) and `input-required` (0.3) both become `input-required`. */
export const stateName = (value: unknown): string | null => {
  const raw = bounded(value, 60);
  if (!raw) return null;
  return raw.startsWith('TASK_STATE_')
    ? raw.slice('TASK_STATE_'.length).toLowerCase().replaceAll('_', '-')
    : raw.toLowerCase();
};

/** 1.0 text parts have no discriminator; 0.3 parts are tagged `kind: "text"`. */
export function partsText(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part) => {
      const p = record(part);
      const tag = p.kind ?? p.type;
      return (tag === undefined || tag === 'text') && typeof p.text === 'string' ? p.text : '';
    })
    .join('');
}

type A2AEvent =
  | { type: 'message'; value: Json }
  | { type: 'task'; value: Json }
  | { type: 'status'; value: Json; final: boolean }
  | { type: 'artifact'; value: Json };
const wrappedEvents = ['statusUpdate', 'artifactUpdate', 'task', 'message'] as const;

/** A 1.0 result names its only payload member; a 0.3 result has a `kind` discriminator. */
export function eventOf(result: Json): A2AEvent | undefined {
  const wrapped = wrappedEvents.filter((key) => Object.hasOwn(result, key));
  if (wrapped.length > 1) return undefined;
  const [tag] = wrapped;
  if (tag === 'statusUpdate') return { type: 'status', value: record(result[tag]), final: false };
  if (tag === 'artifactUpdate') return { type: 'artifact', value: record(result[tag]) };
  if (tag) return { type: tag, value: record(result[tag]) };
  if (result.kind === 'status-update')
    return { type: 'status', value: result, final: result.final === true };
  if (result.kind === 'artifact-update') return { type: 'artifact', value: result };
  if (result.kind === 'task' || result.kind === 'message')
    return { type: result.kind, value: result };
  if (typeof result.id === 'string' && result.status) return { type: 'task', value: result };
  return undefined;
}
