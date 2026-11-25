import type { StatementSync } from 'node:sqlite';
import type { RunEvent } from '../core/contracts.js';

type HistoryReader = {
  prepare(sql: string): StatementSync;
  history(runId: string, after: number, limit: number): RunEvent[];
};

/** Bound payloads before materializing them; a single oversized event can still advance. */
export function readReplayPage(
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
  return { events: count ? store.history(runId, after, count) : [], more };
}
