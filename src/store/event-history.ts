import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isUtf8 } from 'node:buffer';
import type { RunEvent } from '../core/contracts.js';

type HistoryReader = {
  prepare(sql: string): StatementSync;
};

const replayPayloads = new WeakMap<RunEvent, string | Buffer>();
const canonicalReplay = new WeakSet<RunEvent>();
const utf8Stores = new WeakMap<HistoryReader, boolean>();
const markedLargePayload =
  "wire_json=1 AND typeof(payload)='text' AND length(CAST(payload AS BLOB))>=131072";
const decode = (payload: string | Buffer): RunEvent['data'] =>
  JSON.parse(typeof payload === 'string' ? payload : payload.toString('utf8'));
export const replayPayloadOf = (event: RunEvent) => replayPayloads.get(event);
export const canonicalReplayPayloadOf = (event: RunEvent) =>
  canonicalReplay.has(event) ? replayPayloads.get(event) : undefined;

function storesUtf8(store: HistoryReader) {
  const known = utf8Stores.get(store);
  if (known !== undefined) return known;
  // CAST AS BLOB exposes the database's text encoding, which is not always UTF-8.
  const utf8 = store.prepare('PRAGMA encoding').get()?.encoding === 'UTF-8';
  utf8Stores.set(store, utf8);
  return utf8;
}

/** Mark only bytes written by our serializer; old rows and rewritten rows take the safe path. */
export function installEventWireFormat(db: DatabaseSync) {
  if (
    !db
      .prepare('PRAGMA table_info(events)')
      .all()
      .some((row) => row.name === 'wire_json')
  )
    db.exec('ALTER TABLE events ADD COLUMN wire_json INTEGER NOT NULL DEFAULT 0');
  db.exec(`CREATE TRIGGER IF NOT EXISTS event_wire_reset AFTER UPDATE OF payload ON events
    WHEN NEW.wire_json=1 BEGIN UPDATE events SET wire_json=0 WHERE id=NEW.id; END`);
}

export function readEventHistory(
  store: HistoryReader,
  runId: string,
  after: number,
  limit: number,
  replay = false,
): RunEvent[] {
  const readBytes = replay && storesUtf8(store);
  const projection = readBytes
    ? `CASE WHEN ${markedLargePayload} THEN
        CASE WHEN json_valid(payload) THEN CAST(payload AS BLOB) ELSE payload END
        ELSE payload END AS payload, typeof(payload) AS storedType`
    : 'payload' +
      (replay
        ? `,CASE WHEN ${markedLargePayload} THEN json_valid(payload) ELSE 0 END AS canonical`
        : '');
  return store
    .prepare(
      'SELECT id,type,time,' +
        projection +
        ' FROM events WHERE run_id=? AND id>? ORDER BY id LIMIT ?',
    )
    .all(runId, after, limit)
    .map((row) => {
      const head = { id: Number(row.id), runId, time: Number(row.time), type: String(row.type) };
      let payload = row.payload as string | Buffer;
      let canonical = false;
      if (readBytes && row.storedType === 'text' && row.payload instanceof Uint8Array) {
        const bytes = Buffer.from(
          row.payload.buffer,
          row.payload.byteOffset,
          row.payload.byteLength,
        );
        canonical = !bytes.includes(10) && !bytes.includes(13) && isUtf8(bytes);
        // If legacy text was malformed, preserve the normal decoded JSON path.
        payload = canonical ? bytes : bytes.toString('utf8');
      } else if (row.canonical === 1 && typeof payload === 'string') {
        canonical = !payload.includes('\n') && !payload.includes('\r');
      }
      if (!replay || payload.length < 128 * 1024) return { ...head, data: decode(payload) };
      let parsed: RunEvent['data'] | undefined;
      const event = {
        ...head,
        get data() {
          return (parsed ??= decode(payload));
        },
      };
      replayPayloads.set(event, payload);
      if (canonical) canonicalReplay.add(event);
      return event;
    });
}

/** Plan without fetching payloads; a single oversized event can still advance. */
export function planReplayPage(
  store: HistoryReader,
  runId: string,
  after: number,
  limit: number,
  maxBytes: number,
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
  return { count, bytes, more };
}

export type ReplayPagePlan = ReturnType<typeof planReplayPage>;

export function readReplayPage(
  store: HistoryReader,
  runId: string,
  after: number,
  limit: number,
  maxBytes: number,
  native: boolean,
  plan = planReplayPage(store, runId, after, limit, maxBytes),
) {
  return {
    events: plan.count ? readEventHistory(store, runId, after, plan.count, native) : [],
    more: plan.more,
  };
}
