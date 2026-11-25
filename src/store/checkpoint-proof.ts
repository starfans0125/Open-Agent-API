import type { StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type ExecutionStep, type Run, type RunEvent } from '../core/contracts.js';
import { outputCursorSql, projectedTypesSql, type OutputCursor } from './output.js';
import { markOversizedEvent } from './event-replay-size.js';

export type StartCursor = { ordinal: string; cursor: number };
type Evidence =
  | 'model'
  | { start: StartCursor; event?: number }
  | { wake: StartCursor; event?: number; approved?: string }
  | { decision: StartCursor; event?: number; approved: string }
  | { caller: StartCursor; event?: number; approved: string }
  | {
      registration: StartCursor;
      kind: 'opening' | 'suspension';
      event?: number;
      approved: string;
      steps: string;
      missingAction?: string;
      missingStep?: string;
    }
  | { output: OutputCursor }
  | { step: ExecutionStep; artifacts: string[] }
  | { steps: ExecutionStep[]; approvals?: Map<string, string> }
  | { rawSteps: ReadonlyMap<string, string>; approvals: ReadonlyMap<string, string> };
type EventRow = readonly [id: number, type: RunEvent['type'], time: number, payload: string];
type EventRows = string | readonly EventRow[];
const eventRowsMatch = `NOT EXISTS(SELECT 1 FROM json_each($events) j WHERE NOT EXISTS(
      SELECT 1 FROM events e WHERE e.id=json_extract(j.value,'$[0]') AND e.run_id=$run
      AND e.type=json_extract(j.value,'$[1]') AND e.time=json_extract(j.value,'$[2]') AND e.payload=json_extract(j.value,'$[3]')))`;
const stepRowsMatch = `NOT EXISTS(SELECT 1 FROM json_each($stepRows) j WHERE NOT EXISTS(
      SELECT 1 FROM steps s WHERE s.run_id=$run AND s.id=json_extract(j.value,'$[0]') AND s.payload=json_extract(j.value,'$[1]')))`;
function bindEventProof(rows: EventRows, facts: Record<string, string | number>) {
  // A short seal/terminal batch may contain megabytes of text. Compare the original serialized
  // payloads directly; the fixed bound keeps both SQL shapes and statement bindings bounded.
  if (typeof rows !== 'string' && rows.length <= 4)
    return rows
      .map(([id, type, time, payload], index) => {
        const prefix = 'event' + index;
        facts[prefix + 'Id'] = id;
        facts[prefix + 'Type'] = type;
        facts[prefix + 'Time'] = time;
        facts[prefix + 'Payload'] = payload;
        return (
          ' AND EXISTS(SELECT 1 FROM events e WHERE e.run_id=$run' +
          ' AND e.id=$' +
          prefix +
          'Id AND e.type=$' +
          prefix +
          'Type' +
          ' AND e.time=$' +
          prefix +
          'Time AND e.payload=$' +
          prefix +
          'Payload)'
        );
      })
      .join('');
  facts.events = typeof rows === 'string' ? rows : JSON.stringify(rows);
  return ' AND ' + eventRowsMatch;
}
const common = ` FROM runs r JOIN run_summaries m ON m.run_id=r.id AND m.owner=r.owner AND m.subject=r.subject
    AND m.agent_id=r.agent_id AND m.status=r.status AND m.ordinal=r.rowid AND m.total_tokens=$tokens AND m.usage_known=$known
  WHERE r.id=$run AND r.owner=$owner AND r.subject=$subject AND r.agent_id=$agent AND r.status=$status
    AND r.payload=$snapshot AND m.payload=$summary`;
const stepProof =
  'SELECT 1 AS confirmed' +
  common +
  `
    AND EXISTS(SELECT 1 FROM steps s WHERE s.id=$step AND s.run_id=r.id AND s.payload=$stepPayload)
    AND NOT EXISTS(SELECT 1 FROM json_each($artifacts) a WHERE NOT EXISTS(
      SELECT 1 FROM files f WHERE f.id=a.value AND f.owner=r.owner AND f.subject=r.subject
      AND json_extract(f.payload,'$.runId')=r.id AND json_extract(f.payload,'$.id')=f.id AND json_extract(f.payload,'$.owner')=r.owner))`;
const terminalProof =
  'SELECT 1 AS terminal_confirmed' +
  common +
  `
    AND NOT EXISTS(SELECT 1 FROM json_each($steps) j WHERE NOT EXISTS(
      SELECT 1 FROM steps s WHERE s.id=json_extract(j.value,'$[0]') AND s.run_id=r.id AND s.payload=json_extract(j.value,'$[1]')))
    AND NOT EXISTS(SELECT 1 FROM json_each($approvals) j WHERE NOT EXISTS(
      SELECT 1 FROM approvals a WHERE a.id=json_extract(j.value,'$[0]') AND a.run_id=r.id AND a.owner=r.owner AND a.payload=json_extract(j.value,'$[1]')))`;
// Only singletons may exceed the action/step batch budgets. Bind those rows directly.
const singleCancellationProof =
  'SELECT 1 AS terminal_confirmed' +
  common +
  `
    AND EXISTS(SELECT 1 FROM steps s WHERE s.id=$step AND s.run_id=r.id AND s.payload=$stepPayload)
    AND EXISTS(SELECT 1 FROM approvals a WHERE a.id=$approval AND a.run_id=r.id AND a.owner=r.owner AND a.payload=$approvalPayload)`;
const modelProof = 'SELECT 1 AS model_confirmed' + common;
// A fairness yield or explicit resume may start the same run again. Fence this admission,
// not all starts in its history; unrelated progress and approval notifications may still arrive.
const generation = `
    AND r.rowid=$ordinal AND r.session_id=$session
    AND ($cursor=0 OR EXISTS(SELECT 1 FROM events WHERE run_id=r.id AND id=$cursor))
    AND NOT EXISTS(SELECT 1 FROM events e WHERE e.run_id=r.id AND e.id>$cursor AND e.id<>$start
      AND e.type IN ('response.created','response.in_progress','run.queued','run.parked','run.requires_action',
        'response.completed','response.cancelled','response.failed','response.incomplete','run.interrupted',${projectedTypesSql}))`;
const startFacts = common + generation;
const decisionsMatch = `NOT EXISTS(SELECT 1 FROM json_each($decisions) d WHERE NOT EXISTS(
  SELECT 1 FROM approvals a WHERE a.id=json_extract(d.value,'$[0]') AND a.run_id=$run AND a.owner=$owner
  AND a.payload=json_extract(d.value,'$[1]')))`;
type Db = { prepare(sql: string): StatementSync };
export function registrationRowsMatch(store: Db, run: string, events: string, stepRows: string) {
  return !!store
    .prepare('SELECT 1 WHERE ' + eventRowsMatch + ' AND ' + stepRowsMatch)
    .get({ run, events, stepRows });
}
export const approvalRowsMatch = (store: Db, run: Run, decisions: string) =>
  !!store
    .prepare('SELECT 1 WHERE ' + decisionsMatch)
    .get({ run: run.id, owner: run.owner, decisions });
/** A sibling decision can refresh the waiting summary or delivered cursor without replacing
 * the parked generation. Only those fields may be refreshed before a wake has written. */
export function sameParkedGeneration(
  store: Db,
  run: Run,
  saved: string,
  summary: string,
  origin: StartCursor,
  allowToolDisable = false,
) {
  const option = allowToolDisable ? ",'$.checkpoint.toolChoice'" : '';
  const sql =
    `SELECT 1 FROM runs r JOIN run_summaries m ON m.run_id=r.id AND m.owner=r.owner AND m.subject=r.subject
    AND m.agent_id=r.agent_id AND m.status=r.status AND m.ordinal=r.rowid AND m.total_tokens=$tokens AND m.usage_known=$known
    WHERE r.id=$run AND r.owner=$owner AND r.subject=$subject AND r.agent_id=$agent AND r.status=$status
    AND json_remove(r.payload,'$.updatedAt','$.checkpoint.bridge.delivered'${option})=json_remove($saved,'$.updatedAt','$.checkpoint.bridge.delivered'${option})
    ${allowToolDisable ? "AND (json_extract(r.payload,'$.checkpoint.toolChoice') IS json_extract($saved,'$.checkpoint.toolChoice') OR json_extract(r.payload,'$.checkpoint.toolChoice.mode')='none')" : ''}
    AND json_remove(m.payload,'$.updated_at','$.waiting_on')=json_remove($summary,'$.updated_at','$.waiting_on')` +
    generation;
  const facts = {
    run: run.id,
    owner: run.owner,
    subject: run.subject ?? LEGACY_SUBJECT,
    agent: run.agentId,
    status: run.status,
    session: run.sessionId,
    saved,
    summary,
    ...origin,
    start: 0,
    tokens: run.usage?.total_tokens ?? 0,
    known: run.usage === null ? 0 : run.metadata['oaa.usage_complete'] === 'false' ? 2 : 1,
  };
  return () => !!store.prepare(sql).get(facts);
}
const outputProof =
  'SELECT 1 AS output_snapshot_confirmed' +
  common +
  ' AND EXISTS(SELECT 1 FROM run_output_baselines b WHERE b.run_id=r.id AND b.cursor=$base AND b.payload=$baseline' +
  outputCursorSql +
  ')';

/** Freeze the intended values; later verification is one read snapshot, never a write. */
export const freezeCheckpointEvents = (events: RunEvent[]): EventRow[] =>
  events.map((e) => [e.id, e.type, e.time, JSON.stringify(e.data)]);
export const encodeCheckpointEvents = (events: RunEvent[], prior: readonly EventRow[] = []) =>
  JSON.stringify([...prior, ...freezeCheckpointEvents(events)]);
export function decodeCheckpointEvents(runId: string, encoded: EventRows): RunEvent[] {
  const rows = typeof encoded === 'string' ? (JSON.parse(encoded) as EventRow[]) : encoded;
  return rows.map(([id, type, time, payload]) =>
    markOversizedEvent({ id, runId, type, time, data: JSON.parse(payload) }, payload),
  );
}
export function checkpointProof(
  store: { prepare(sql: string): StatementSync },
  run: Run,
  snapshot: string,
  summary: string,
  events: EventRows,
  evidence: Evidence,
) {
  let sql: string;
  const facts: Record<string, string | number> = {
    run: run.id,
    owner: run.owner,
    subject: run.subject ?? LEGACY_SUBJECT,
    agent: run.agentId,
    status: run.status,
    snapshot,
    summary,
    tokens: run.usage?.total_tokens ?? 0,
    known: run.usage === null ? 0 : run.metadata['oaa.usage_complete'] === 'false' ? 2 : 1,
  };
  const checkEvents = bindEventProof(events, facts);
  if (
    evidence === 'model' ||
    'start' in evidence ||
    'wake' in evidence ||
    'decision' in evidence ||
    'caller' in evidence ||
    'registration' in evidence
  ) {
    if (evidence === 'model') sql = modelProof;
    else {
      const registered = evidence.event !== undefined;
      if ('start' in evidence) {
        sql =
          (registered ? 'SELECT 1 AS start_confirmed' : 'SELECT 1 AS queued_confirmed') +
          startFacts;
        Object.assign(facts, evidence.start);
      } else {
        let label: string;
        if ('registration' in evidence) {
          label = (registered ? '' : 'prior_') + evidence.kind + '_confirmed';
          Object.assign(facts, evidence.registration, { stepRows: evidence.steps });
        } else if ('caller' in evidence) {
          label = registered ? 'caller_results_confirmed' : 'pending_caller_confirmed';
          Object.assign(facts, evidence.caller);
        } else if ('decision' in evidence) {
          label = registered ? 'decision_confirmed' : 'pending_decision_confirmed';
          Object.assign(facts, evidence.decision);
        } else {
          label = registered ? 'wake_confirmed' : 'parked_confirmed';
          Object.assign(facts, evidence.wake);
        }
        sql = 'SELECT 1 AS ' + label + startFacts + ' AND ' + decisionsMatch;
        if ('registration' in evidence) {
          sql += ' AND ' + stepRowsMatch;
          if (evidence.missingAction) {
            sql += ' AND NOT EXISTS(SELECT 1 FROM approvals WHERE id=$missingAction)';
            facts.missingAction = evidence.missingAction;
          }
          if (evidence.missingStep) {
            sql += ' AND NOT EXISTS(SELECT 1 FROM steps WHERE id=$missingStep)';
            facts.missingStep = evidence.missingStep;
          }
        }
        if (!registered && 'caller' in evidence)
          sql += ' AND NOT EXISTS(SELECT 1 FROM events WHERE run_id=r.id AND id>$cursor)';
        facts.decisions = evidence.approved ?? '[]';
      }
      facts.session = run.sessionId;
      facts.start = evidence.event ?? 0;
    }
    sql += checkEvents;
    return (first?: number) =>
      first === undefined
        ? !!store.prepare(sql).get(facts)
        : !!store
            .prepare(
              sql +
                ` AND EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='events' AND typeof(seq)='integer' AND seq>=0 AND seq<$first)
      AND NOT EXISTS(SELECT 1 FROM events WHERE id>=$first)`,
            )
            .get({ ...facts, first });
  }
  if ('step' in evidence) {
    sql = stepProof;
    facts.step = evidence.step.id;
    facts.stepPayload = JSON.stringify(evidence.step);
    facts.artifacts = JSON.stringify(evidence.artifacts);
  } else if ('output' in evidence) {
    sql = outputProof;
    const { cursor, base, baseline } = evidence.output;
    Object.assign(facts, { cursor, base, baseline });
  } else if (
    'rawSteps' in evidence &&
    evidence.rawSteps.size === 1 &&
    evidence.approvals.size === 1
  ) {
    sql = singleCancellationProof;
    const [step, stepPayload] = evidence.rawSteps.entries().next().value!;
    const [approval, approvalPayload] = evidence.approvals.entries().next().value!;
    Object.assign(facts, { step, stepPayload, approval, approvalPayload });
  } else {
    sql = terminalProof;
    facts.steps = JSON.stringify(
      'rawSteps' in evidence
        ? [...evidence.rawSteps]
        : evidence.steps.map((s) => [s.id, JSON.stringify(s)]),
    );
    facts.approvals = JSON.stringify(evidence.approvals ? [...evidence.approvals] : []);
  }
  sql += checkEvents;
  return () => !!store.prepare(sql).get(facts);
}
