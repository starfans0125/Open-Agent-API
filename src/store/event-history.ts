import type { StatementSync } from 'node:sqlite';
import type { RunEvent } from '../core/contracts.js';

type HistoryReader = {
  prepare(sql: string): StatementSync;
};

const replayPayloads = new WeakMap<RunEvent, string>();
export const replayPayloadOf = (event: RunEvent) => replayPayloads.get(event);

export function readEventHistory(
  store: HistoryReader,
  runId: string,
  after: number,
  limit: number,
  replay = false,
): RunEvent[] {
  return store
    .prepare('SELECT id,type,time,payload FROM events WHERE run_id=? AND id>? ORDER BY id LIMIT ?')
    .all(runId, after, limit)
    .map((row) => {
      const head = { id: Number(row.id), runId, time: Number(row.time), type: String(row.type) };
      const payload = row.payload as string;
      if (!replay || payload.length < 128 * 1024) return { ...head, data: JSON.parse(payload) };
      let parsed: RunEvent['data'] | undefined;
      const event = {
        ...head,
        get data() {
          return (parsed ??= JSON.parse(payload));
        },
      };
      replayPayloads.set(event, payload);
      return event;
    });
}

/** Bound payloads before materializing them; a single oversized event can still advance. */
export function readReplayPage(
  store: HistoryReader,
  runId: string,
  after: number,
  limit: number,
  maxBytes: number,
  native: boolean,
) {
  let count = 0;
  let bytes = 0;
  let more = false;
  for (const row of store
    .prepare(
      'SELECT length(CAST(payload AS BLOB)) AS bytes FROM events WHERE run_id=? AND id>? ORDER BY id LIMIT ?',
    )
    .iterate(runId, after, limit + 1)) {
    const size = Number(row.bytes);
    if (count && (count === limit || bytes + size > maxBytes)) {
      more = true;
      break;
    }
    count++;
    bytes += size;
    if (bytes >= maxBytes) {
      more = true;
      break;
    }
  }
  return { events: count ? readEventHistory(store, runId, after, count, native) : [], more };
}
