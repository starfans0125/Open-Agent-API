import type { RunEvent } from '../core/contracts.js';
import { canonicalReplayPayloadOf, replayPayloadOf } from '../store/event-history.js';
import type { Store } from '../store/store.js';
import type { openEventStream } from './streams.js';

const CACHE_BYTES = 16 * 1024 * 1024;
const CACHE_ENTRIES = 4;
type Entry = {
  owner: string;
  run: string;
  type: string;
  time: number;
  payload: string | Buffer;
  parts: readonly Buffer[];
  weight: number;
  users: number;
};
type Cache = { entries: Map<number, Entry>; weight: number };
const caches = new WeakMap<Store, Cache>();
const wireTail = Buffer.from('}\n\n');
const payloadWeight = (payload: string | Buffer) =>
  typeof payload === 'string' ? payload.length * 2 : payload.length;
const equalPayload = (a: string | Buffer, b: string | Buffer) =>
  typeof a === 'string' ? a === b : Buffer.isBuffer(b) && a.equals(b);

function canonicalHead({ id, runId, type, time }: RunEvent) {
  return (
    `id: ${id}\nevent: ${type}\ndata: ` +
    JSON.stringify({ id, runId, time, type }).slice(0, -1) +
    ',"data":'
  );
}

export function nativeEventWire(event: RunEvent) {
  const payload = canonicalReplayPayloadOf(event);
  if (payload !== undefined) return canonicalHead(event) + payload.toString() + '}\n\n';
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function eventParts(event: RunEvent): readonly Buffer[] {
  const payload = canonicalReplayPayloadOf(event);
  return Buffer.isBuffer(payload)
    ? [Buffer.from(canonicalHead(event)), payload, wireTail]
    : [Buffer.from(nativeEventWire(event))];
}

export function writeNativeReplay(
  store: Store,
  owner: string,
  event: RunEvent,
  stream: Pick<ReturnType<typeof openEventStream>, 'write' | 'writeEncoded'>,
) {
  if (
    replayPayloadOf(event) !== undefined &&
    stream.writeEncoded(() => {
      const shared = leaseNativeReplayWire(store, owner, event);
      if (shared) return shared;
      if (Buffer.isBuffer(canonicalReplayPayloadOf(event)))
        return { parts: eventParts(event), release: () => {} };
      return undefined;
    }) !== undefined
  )
    return;
  stream.write(nativeEventWire(event));
}

/** Share only active, large native replay frames whose current stored bytes match exactly. */
export function leaseNativeReplayWire(store: Store, owner: string, event: RunEvent) {
  const payload = replayPayloadOf(event);
  if (payload === undefined) return;
  let cache = caches.get(store);
  if (!cache) {
    cache = { entries: new Map(), weight: 0 };
    caches.set(store, cache);
  }
  const { entries } = cache;
  let entry = entries.get(event.id);
  if (entry) {
    // This is a byte reuse check, not an authorization check or an independent source of truth.
    if (
      entry.owner !== owner ||
      entry.run !== event.runId ||
      entry.type !== event.type ||
      entry.time !== event.time ||
      !equalPayload(entry.payload, payload)
    )
      return;
  } else {
    const evidenceBytes = payloadWeight(payload);
    if (entries.size >= CACHE_ENTRIES || cache.weight + evidenceBytes > CACHE_BYTES) return;
    const parts = eventParts(event);
    // Count the evidence and frame conservatively, even when they refer to the same bytes.
    const weight = parts.reduce((size, part) => size + part.length, evidenceBytes);
    if (cache.weight + weight > CACHE_BYTES) return { parts, release: () => {} };
    entry = {
      owner,
      run: event.runId,
      type: event.type,
      time: event.time,
      payload,
      parts,
      weight,
      users: 0,
    };
    entries.set(event.id, entry);
    cache.weight += weight;
  }
  const active = entry;
  const state = cache;
  const id = event.id;
  active.users++;
  let released = false;
  return {
    parts: active.parts,
    release: () => {
      if (released) return;
      released = true;
      if (--active.users) return;
      entries.delete(id);
      state.weight -= active.weight;
    },
  };
}
