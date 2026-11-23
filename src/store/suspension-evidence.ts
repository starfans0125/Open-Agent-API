import type { StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type Run, type RunEvent, type ExecutionStep } from '../core/contracts.js';
import { sha, canonical } from '../core/util.js';
import {
  originalRequest,
  type Approval,
  type DecisionScope,
  type OpeningReceipt,
} from './approval-evidence.js';
import { projectedTypesSql } from './output.js';
import type { TerminalPublications } from './terminal-publication.js';

export type SuspensionView = DecisionScope &
  Pick<Run, 'route'> & {
    checkpoint: Pick<
      Run['checkpoint'],
      'suspension' | 'deadlineAt' | 'turn' | 'phase' | 'startReceipt'
    >;
  };
type Wait = NonNullable<Run['checkpoint']['suspension']>;
export const bindingOf = (action: Approval, opening?: OpeningReceipt) => [
  action.id,
  opening?.digest ?? sha(JSON.stringify(originalRequest(action))),
];
type Ledger = { prepare(sql: string): StatementSync; terminalPublications: TerminalPublications };
export function registrationSteps(
  s: Ledger,
  run: DecisionScope,
  actions: Approval[],
  boundary: 'opening' | 'suspension',
  proposed?: ExecutionStep,
) {
  const needed = actions.filter((a) => a.kind === 'tool' || a.kind === 'client_tool');
  const rows: [string, string][] = [];
  if (!needed.length) return rows;
  const stored = s
    .prepare(
      `SELECT s.id,s.payload FROM json_each(?) j CROSS JOIN steps s ON s.id=j.value AND s.run_id=?
    ORDER BY CAST(j.key AS INTEGER)`,
    )
    .all(JSON.stringify(needed.map((a) => a.stepId)), run.id);
  const byId = new Map(stored.map((row) => [String(row.id), String(row.payload)]));
  for (const a of needed) {
    const raw = byId.get(a.stepId);
    if (!raw && proposed?.id === a.stepId) continue;
    const step = raw && (JSON.parse(raw) as ExecutionStep);
    if (
      !step ||
      step.id !== a.stepId ||
      step.runId !== run.id ||
      step.status !== 'pending' ||
      step.name !== a.detail.tool ||
      canonical(step.arguments) !== canonical(a.detail.arguments) ||
      (proposed && (step.callId !== proposed.callId || step.effect !== proposed.effect))
    )
      throw s.terminalPublications.detachedRun(run.id, boundary);
    rows.push([step.id, raw!]);
  }
  return rows;
}
function digest(
  run: SuspensionView,
  wait: Wait,
  bindings: string[][],
  steps: [string, string][],
  attempt: string,
  event: number,
  time: number,
  deadline: number,
  type: string,
  payload: string,
) {
  return sha(
    JSON.stringify([
      run.id,
      run.owner,
      run.subject ?? LEGACY_SUBJECT,
      run.agentId,
      run.sessionId,
      run.digest,
      run.createdAt,
      run.route,
      run.checkpoint.approvalAuthority ?? null,
      run.checkpoint.startReceipt,
      run.checkpoint.phase,
      run.checkpoint.turn,
      deadline,
      wait.kind,
      wait.approvalIds,
      bindings,
      steps,
      attempt,
      event,
      time,
      type,
      payload,
    ]),
  );
}
export function sealSuspension(
  run: Run,
  bindings: string[][],
  steps: [string, string][],
  attempt: string,
  e: RunEvent,
) {
  const wait = run.checkpoint.suspension!;
  const deadlineAt = run.checkpoint.deadlineAt!;
  return {
    attempt,
    event: e.id,
    time: e.time,
    deadlineAt,
    digest: digest(
      run,
      wait,
      bindings,
      steps,
      attempt,
      e.id,
      e.time,
      deadlineAt,
      e.type,
      JSON.stringify(e.data),
    ),
  };
}
/** Only the original registration and its own optional wake may precede this readmission. */
export function verifySuspension(
  store: Ledger,
  run: SuspensionView,
  bindings: string[][],
  actions: Approval[],
) {
  const wait = run.checkpoint.suspension,
    r = wait?.registration;
  if (!wait || r === undefined) return; // A legacy suspension still follows the legacy decision checks.
  const invalid = () => store.terminalPublications.detachedRun(run.id, 'suspension');
  if (
    !r ||
    !/^park_[a-f0-9]{32}$/.test(r.attempt) ||
    !Number.isSafeInteger(r.event) ||
    r.event <= 0 ||
    !Number.isSafeInteger(r.time) ||
    !Number.isSafeInteger(r.deadlineAt) ||
    run.checkpoint.deadlineAt === undefined ||
    run.checkpoint.deadlineAt > r.deadlineAt
  )
    throw invalid();
  const row = store
    .prepare(
      `SELECT e.type,e.payload FROM runs p JOIN events e ON e.run_id=p.id AND e.id=$event AND e.time=$time
    WHERE p.id=$run AND p.owner=$owner AND p.subject=$subject AND p.agent_id=$agent AND p.session_id=$session
    AND p.status IN ('requires_action','queued','in_progress') AND json_extract(p.payload,'$.digest')=$digest AND json_extract(p.payload,'$.createdAt')=$created
    AND (p.status='in_progress' OR json_extract(p.payload,'$.checkpoint.suspension.registration.attempt')=$attempt)
    AND NOT EXISTS(SELECT 1 FROM events n WHERE n.run_id=p.id AND n.id>e.id
      AND n.type IN ('response.created','run.queued','run.parked','run.requires_action','response.completed','response.cancelled','response.failed','response.incomplete','run.interrupted',${projectedTypesSql})
      AND NOT(n.id=$wake AND n.type='run.queued'))
    AND (SELECT count(*) FROM events n WHERE n.run_id=p.id AND n.id>e.id AND n.type='response.in_progress')=(p.status='in_progress')`,
    )
    .get({
      event: r.event,
      time: r.time,
      run: run.id,
      owner: run.owner,
      subject: run.subject ?? LEGACY_SUBJECT,
      agent: run.agentId,
      session: run.sessionId,
      digest: run.digest,
      created: run.createdAt,
      attempt: r.attempt,
      wake: wait.kind === 'approval' ? (wait.wake?.event ?? 0) : 0,
    });
  const type = wait.kind === 'approval' ? 'run.parked' : 'run.queued';
  if (
    row?.type !== type ||
    typeof row.payload !== 'string' ||
    r.digest !==
      digest(
        run,
        wait,
        bindings,
        registrationSteps(store, run, actions, 'suspension'),
        r.attempt,
        r.event,
        r.time,
        r.deadlineAt,
        type,
        row.payload,
      )
  )
    throw invalid();
}
