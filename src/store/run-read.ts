import type { StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type Run } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import type { Projection } from './output.js';
import type { RunCheckpoints } from './run-checkpoints.js';
import type { TerminalPublications } from './terminal-publication.js';

type Reader = {
  prepare(sql: string): StatementSync;
  runCheckpoints: Pick<RunCheckpoints, 'captureQueued' | 'captureParked'>;
  terminalPublications: TerminalPublications;
};
type Project = (id: string, owner: string) => Projection;
const scheduling = `SELECT r.owner,r.subject,r.agent_id,r.session_id,r.status,r.payload,CAST(r.rowid AS TEXT) AS ordinal,
  m.payload AS summary,coalesce((SELECT max(id) FROM events WHERE run_id=r.id),0) AS cursor
  FROM runs r LEFT JOIN run_summaries m ON m.run_id=r.id AND m.owner=r.owner AND m.subject=r.subject
    AND m.agent_id=r.agent_id AND m.status=r.status AND m.ordinal=r.rowid
  WHERE r.id=? AND `;
const queued = scheduling + "r.status='queued'",
  parked = scheduling + "r.status IN ('requires_action','queued')";
type Scope = { owner?: string; subject?: string };
export function readRun(store: Reader, id: string, project: Project, scope: Scope): Run;
export function readRun(
  store: Reader,
  id: string,
  project: Project,
  scope: 'admission' | 'parked',
): Run | undefined;
export function readRun(
  store: Reader,
  id: string,
  project: Project,
  scope: Scope | 'admission' | 'parked',
) {
  const admit = typeof scope === 'string',
    boundary = scope === 'parked' ? 'wake' : 'start';
  const row = store
    .prepare(
      scope === 'parked'
        ? parked
        : admit
          ? queued
          : 'SELECT owner,subject,payload FROM runs WHERE id=?',
    )
    .get(id);
  if (admit && (!row || store.terminalPublications.issue(id))) return;
  if (
    !row ||
    (!admit &&
      ((scope.owner !== undefined && scope.owner !== row.owner) ||
        (scope.subject !== undefined && scope.subject !== row.subject)))
  )
    throw new Fault('run_not_found', 'Response not found.', 404);
  const saved = String(row.payload);
  let run: Run;
  try {
    run = JSON.parse(saved) as Run;
  } catch (error) {
    if (!admit) throw error;
    store.terminalPublications.detachedRun(id, boundary);
    return;
  }
  const subject = String(row.subject ?? LEGACY_SUBJECT);
  if (
    admit &&
    (!run?.checkpoint ||
      !Array.isArray(run.checkpoint.messages) ||
      !run.metadata ||
      !run.route ||
      typeof run.digest !== 'string' ||
      run.id !== id ||
      run.owner !== row.owner ||
      run.status !== row.status ||
      run.agentId !== row.agent_id ||
      run.sessionId !== row.session_id ||
      (run.subject != null && run.subject !== subject) ||
      typeof row.summary !== 'string')
  ) {
    store.terminalPublications.detachedRun(id, boundary);
    return;
  }
  run.subject = subject;
  const projection = project(id, String(row.owner));
  run.output = projection.messages.map((m) => ({ ...m }));
  run.updatedAt = Math.max(run.updatedAt, projection.updatedAt);
  if (admit) {
    const origin = { ordinal: String(row.ordinal), cursor: Number(row.cursor) };
    if (scope === 'admission')
      store.runCheckpoints.captureQueued(run, saved, String(row.summary), origin);
    else store.runCheckpoints.captureParked(run, saved, String(row.summary), origin);
  }
  return run;
}
