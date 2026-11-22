import type { StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type ExecutionStep, type Run, type RunEvent } from '../core/contracts.js';
import { outputCursorSql, type OutputCursor } from './output.js';

type Evidence =
  | 'model'
  | { output: OutputCursor }
  | { step: ExecutionStep; artifacts: string[] }
  | { steps: ExecutionStep[]; approvals?: Map<string, string> };
const common = ` FROM runs r JOIN run_summaries m ON m.run_id=r.id AND m.owner=r.owner AND m.subject=r.subject
    AND m.agent_id=r.agent_id AND m.status=r.status AND m.ordinal=r.rowid AND m.total_tokens=$tokens AND m.usage_known=$known
  WHERE r.id=$run AND r.owner=$owner AND r.subject=$subject AND r.agent_id=$agent AND r.status=$status
    AND r.payload=$snapshot AND m.payload=$summary
    AND NOT EXISTS(SELECT 1 FROM json_each($events) j WHERE NOT EXISTS(
      SELECT 1 FROM events e WHERE e.id=json_extract(j.value,'$[0]') AND e.run_id=r.id
      AND e.type=json_extract(j.value,'$[1]') AND e.time=json_extract(j.value,'$[2]') AND e.payload=json_extract(j.value,'$[3]')))`;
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
const modelProof = 'SELECT 1 AS model_confirmed' + common;
const outputProof =
  'SELECT 1 AS output_snapshot_confirmed' +
  common +
  ' AND EXISTS(SELECT 1 FROM run_output_baselines b WHERE b.run_id=r.id AND b.cursor=$base AND b.payload=$baseline' +
  outputCursorSql +
  ')';

/** Freeze the intended values; later verification is one read snapshot, never a write. */
export const encodeCheckpointEvents = (events: RunEvent[]) =>
  JSON.stringify(events.map((e) => [e.id, e.type, e.time, JSON.stringify(e.data)]));
export function decodeCheckpointEvents(runId: string, encoded: string): RunEvent[] {
  const rows = JSON.parse(encoded) as [number, RunEvent['type'], number, string][];
  return rows.map(([id, type, time, payload]) => ({
    id,
    runId,
    type,
    time,
    data: JSON.parse(payload),
  }));
}
export function checkpointProof(
  store: { prepare(sql: string): StatementSync },
  run: Run,
  snapshot: string,
  summary: string,
  events: string,
  evidence: Evidence,
) {
  const sql =
    evidence === 'model'
      ? modelProof
      : 'output' in evidence
        ? outputProof
        : 'step' in evidence
          ? stepProof
          : terminalProof;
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
    events,
  };
  if (evidence === 'model')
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
  if ('step' in evidence) {
    facts.step = evidence.step.id;
    facts.stepPayload = JSON.stringify(evidence.step);
    facts.artifacts = JSON.stringify(evidence.artifacts);
  } else if ('output' in evidence) {
    const { cursor, base, baseline } = evidence.output;
    Object.assign(facts, { cursor, base, baseline });
  } else {
    facts.steps = JSON.stringify(evidence.steps.map((s) => [s.id, JSON.stringify(s)]));
    facts.approvals = JSON.stringify(evidence.approvals ? [...evidence.approvals] : []);
  }
  return () => !!store.prepare(sql).get(facts);
}
