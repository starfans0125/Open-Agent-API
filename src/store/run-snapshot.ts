import type { StatementSync } from 'node:sqlite';
import type { Run } from '../core/contracts.js';
import { sourcesOf, transitionFault } from '../core/run-status.js';
import { inputPreview } from './inspection.js';
import { waitingOn } from './waiting.js';
type Db = { prepare(sql: string): StatementSync };

export function saveSummary(db: Db, run: Run): string {
  const summary = {
    id: run.id,
    agent: run.agentId,
    model: run.route.model,
    route: run.route.id,
    status: run.status,
    created_at: run.createdAt,
    updated_at: run.updatedAt,
    usage: run.usage,
    error: run.error,
    input: inputPreview(run.input),
    ...waitingOn(db, run.id, run.status),
  };
  const payload = JSON.stringify(summary);
  db.prepare(
    `INSERT INTO run_summaries(run_id,owner,agent_id,status,ordinal,total_tokens,usage_known,payload,subject)
      SELECT id,owner,agent_id,status,rowid,?,?,?,subject FROM runs WHERE id=?
      ON CONFLICT(run_id) DO UPDATE SET status=excluded.status,total_tokens=excluded.total_tokens,usage_known=excluded.usage_known,payload=excluded.payload`,
  ).run(
    run.usage?.total_tokens ?? 0,
    run.usage === null ? 0 : run.metadata['oaa.usage_complete'] === 'false' ? 2 : 1,
    payload,
    run.id,
  );
  return payload;
}
/**
 * 落盘运行状态：转移表折进 UPDATE 的 WHERE（只有库里当前状态是合法来源时才写），不多一次往返；
 * 没写进去时才读一次当前状态，抛 invalid_run_transition，外层事务随之回滚。
 */
export function writeStatus(db: Db, view: Run, payload: string): void {
  const sources = sourcesOf(view.status, view.checkpoint.phase);
  const res = db
    .prepare(
      `UPDATE runs SET status=?,payload=? WHERE id=? AND owner=? AND status IN ('${sources.join("','")}')`,
    )
    .run(view.status, payload, view.id, view.owner);
  if (Number(res.changes) > 0) return;
  const row = db.prepare('SELECT status FROM runs WHERE id=? AND owner=?').get(view.id, view.owner);
  if (row) throw transitionFault(String(row.status), view.status, view.checkpoint.phase);
}
