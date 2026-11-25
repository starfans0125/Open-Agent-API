import type { SQLOutputValue, StatementSync } from 'node:sqlite';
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
const matchesIndexedRun = (run: Run, row: Record<string, SQLOutputValue>, id: string) =>
  run?.checkpoint &&
  Array.isArray(run.checkpoint.messages) &&
  run.metadata &&
  run.route &&
  typeof run.digest === 'string' &&
  run.id === id &&
  run.owner === row.owner &&
  run.status === row.status &&
  run.agentId === row.agent_id &&
  run.sessionId === row.session_id;
const matchesSubject = (run: Run, subject: string) =>
  run.subject == null || run.subject === subject;

/** A mismatched subject is never returned as a recoverable run. The scheduler can
 * use the indexed subject only to retire a queued child with no scoped parent. */
export function readRecoveryRun(
  store: Reader,
  id: string,
  project: Project,
  cancelMismatchedChild?: (run: Run) => boolean,
): Run | undefined {
  const row = store
    .prepare('SELECT owner,subject,agent_id,session_id,status,payload FROM runs WHERE id=?')
    .get(id);
  if (!row) return;
  const subject = String(row.subject ?? LEGACY_SUBJECT);
  const quarantine = () => {
    store.terminalPublications.detachedRun(id);
    return undefined;
  };
  let run: Run;
  let wrongSubject: boolean;
  try {
    run = JSON.parse(String(row.payload)) as Run;
    if (
      !matchesIndexedRun(run, row, id) ||
      typeof run.metadata !== 'object' ||
      Array.isArray(run.metadata) ||
      Object.values(run.metadata).some((value) => typeof value !== 'string') ||
      typeof run.input !== 'string' ||
      typeof run.route.id !== 'string' ||
      typeof run.route.model !== 'string' ||
      !Array.isArray(run.fileIds) ||
      !Array.isArray(run.artifactIds) ||
      (run.checkpoint.keyId !== undefined && typeof run.checkpoint.keyId !== 'string') ||
      (run.checkpoint.parentStepId !== undefined &&
        typeof run.checkpoint.parentStepId !== 'string') ||
      (run.checkpoint.suspension && !Array.isArray(run.checkpoint.suspension.approvalIds))
    )
      return quarantine();
    wrongSubject = !matchesSubject(run, subject);
    if (wrongSubject && (!cancelMismatchedChild || run.status !== 'queued')) return quarantine();
    const projection = project(id, run.owner);
    run.subject = subject;
    run.output = projection.messages.map((m) => ({ ...m }));
    run.updatedAt = Math.max(run.updatedAt, projection.updatedAt);
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error instanceof Fault &&
        (error.code === 'invalid_output_event' || error.code === 'run_not_found'))
    )
      return quarantine();
    throw error;
  }
  if (!wrongSubject) return run;
  if (!cancelMismatchedChild?.(run)) return quarantine();
  return undefined;
}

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
    (!matchesIndexedRun(run, row, id) ||
      !matchesSubject(run, subject) ||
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
