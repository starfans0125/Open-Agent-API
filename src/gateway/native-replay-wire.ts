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
  payload: string;
  buffer: Buffer;
  weight: number;
  users: number;
};
type Cache = { entries: Map<number, Entry>; weight: number };
const caches = new WeakMap<Store, Cache>();

export function nativeEventWire(event: RunEvent) {
  const payload = canonicalReplayPayloadOf(event);
  const { id, runId, type, time } = event;
  const data =
    payload === undefined
      ? JSON.stringify(event)
      : JSON.stringify({ id, runId, time, type }).slice(0, -1) + ',"data":' + payload + '}';
  return `id: ${id}\nevent: ${type}\ndata: ${data}\n\n`;
}

export function writeNativeReplay(
  store: Store,
  owner: string,
  event: RunEvent,
  stream: Pick<ReturnType<typeof openEventStream>, 'write' | 'writeEncoded'>,
) {
  if (
    replayPayloadOf(event) !== undefined &&
    stream.writeEncoded(() => leaseNativeReplayWire(store, owner, event)) !== undefined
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
      entry.payload !== payload
    )
      return;
  } else {
    if (entries.size >= CACHE_ENTRIES || cache.weight + payload.length * 2 > CACHE_BYTES) return;
    const buffer = Buffer.from(nativeEventWire(event));
    const weight = buffer.length + payload.length * 2;
    if (cache.weight + weight > CACHE_BYTES) return { buffer, release: () => {} };
    entry = {
      owner,
      run: event.runId,
      type: event.type,
      time: event.time,
      payload,
      buffer,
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
    buffer: active.buffer,
    release: () => {
      if (released) return;
      released = true;
      if (--active.users) return;
      entries.delete(id);
      state.weight -= active.weight;
    },
  };
}
