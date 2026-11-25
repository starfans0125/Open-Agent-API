import type { RunEvent } from '../core/contracts.js';

export const REPLAY_PAGE_BYTES = 256 * 1024;
const oversized = new WeakSet<RunEvent>();

export function markOversizedEvent<T extends RunEvent>(event: T, payload: string): T {
  // Use the serialized payload, including JSON escapes, without keeping the serialized string.
  if (payload.length * 3 > REPLAY_PAGE_BYTES && Buffer.byteLength(payload) > REPLAY_PAGE_BYTES)
    oversized.add(event);
  return event;
}

export const isOversizedEvent = (event: RunEvent) => oversized.has(event);
