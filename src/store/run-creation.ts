import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type ExecutionStep, type Run, type RunEvent } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { bi } from '../core/locale.js';
import type { EventInput } from './output.js';
import { isWriteUnavailable } from './checkpoint.js';

type Statements = { prepare(sql: string): StatementSync };
/** The persisted idempotency key is namespaced by caller inside the owner. */
export const idemKey = (subject: string, key: string) => `${subject}\n${key}`;
export function replayId(
  row: { id: string; fingerprint: string | null } | undefined,
  fingerprint?: string,
) {
  if (row && row.fingerprint !== fingerprint)
    throw new Fault('idempotency_conflict', 'The key was used for different input.', 409);
  return row?.id;
}
export function insertNewRun(
  store: Statements,
  run: Run,
  snapshot: string,
  idem?: string,
  fingerprint?: string,
) {
  store
    .prepare(
      'INSERT INTO runs(id,owner,agent_id,session_id,status,payload,idem,fingerprint,subject) VALUES(?,?,?,?,?,?,?,?,?)',
    )
    .run(
      run.id,
      run.owner,
      run.agentId,
      run.sessionId,
      run.status,
      snapshot,
      idem ? idemKey(run.subject ?? LEGACY_SUBJECT, idem) : null,
      fingerprint ?? null,
      run.subject ?? LEGACY_SUBJECT,
    );
  store
    .prepare('INSERT INTO run_output_baselines VALUES(?,0,?)')
    .run(run.id, JSON.stringify(run.output));
}

export type ParentStepStart = { step: ExecutionStep; depth: number };
export class UnconfirmedRunCommit extends Fault {
  constructor(
    readonly runId: string,
    readonly parentStep?: ExecutionStep,
  ) {
    super(
      'effect_outcome_unknown',
      bi(
        `无法确认运行 ${runId} 的提交结果，请先按 ID 查询，不要直接重发。`,
        `The commit for run ${runId} could not be confirmed. Check its state before resubmitting.`,
      ),
      409,
      true,
    );
  }
}

export class UnconfirmedAdmissionCommit extends UnconfirmedRunCommit {
  constructor(
    runId: string,
    parentStep: ExecutionStep | undefined,
    readonly inspect: () => 'committed' | 'absent' | 'unknown',
  ) {
    super(runId, parentStep);
  }
}

const readAdmission = `SELECT r.owner,r.subject,e.run_id AS event_run,e.type,e.time,
    (SELECT seq FROM sqlite_sequence WHERE name='events') AS event_high_water
  FROM (SELECT 1)
  LEFT JOIN runs r ON r.id=$run
  LEFT JOIN events e ON e.id=$event`;

function admissionProof(
  store: Statements & { db: DatabaseSync },
  run: string,
  owner: string,
  subject: string,
  event: number,
  type: string,
  time: number,
): UnconfirmedAdmissionCommit['inspect'] {
  return () => {
    if (store.db.isTransaction) return 'unknown';
    try {
      const row = store.prepare(readAdmission).get({ run, event })!;
      if (
        row.owner === owner &&
        row.subject === subject &&
        row.event_run === run &&
        row.type === type &&
        row.time === time
      )
        return 'committed';
      // A rolled-back event ID can be reused, but a committed ID cannot. A missing
      // ID below the high-water mark is not proof of rollback (it may have been deleted).
      const highWater = row.event_high_water;
      const reused = typeof row.event_run === 'string' && row.event_run !== run;
      const notReached =
        highWater === null ||
        (typeof highWater === 'number' &&
          Number.isSafeInteger(highWater) &&
          highWater >= 0 &&
          highWater < event);
      if (row.owner === null && (reused || (row.event_run === null && notReached))) return 'absent';
    } catch {
      // Unreadable evidence is not proof of either outcome.
    }
    return 'unknown';
  };
}

/** An I/O failure can arrive after COMMIT. Only confirmed evidence permits publication. */
export function commitNewRun(
  store: Statements & { db: DatabaseSync },
  run: Run,
  parent?: ParentStepStart,
  event?: RunEvent,
) {
  try {
    store.db.exec('COMMIT');
  } catch (error) {
    if (store.db.isTransaction || !isWriteUnavailable(error)) throw error;
    const step: ExecutionStep | undefined = parent && {
      ...parent.step,
      childRunId: run.id,
      status: 'uncertain',
      error: 'effect_outcome_unknown',
    };
    const subject = run.subject ?? LEGACY_SUBJECT;
    if (event) {
      const inspect = admissionProof(
        store,
        run.id,
        run.owner,
        subject,
        event.id,
        event.type,
        event.time,
      );
      const seen = inspect();
      if (seen === 'committed') return;
      if (seen === 'absent') throw error;
      throw new UnconfirmedAdmissionCommit(run.id, step, inspect);
    }
    let saved;
    try {
      saved = store
        .prepare('SELECT 1 FROM runs WHERE id=? AND owner=? AND subject=?')
        .get(run.id, run.owner, subject);
    } catch {
      throw new UnconfirmedRunCommit(run.id, step);
    }
    if (!saved) throw error;
  }
}
const active = new Set(['queued', 'in_progress', 'requires_action']);

/** Only a root admission with no durable start or other progress is recoverable as a first start. */
export function unstartedRootAdmission(store: Statements, run: Run): boolean {
  if (
    run.status !== 'queued' ||
    run.checkpoint.phase !== 'model' ||
    !run.checkpoint.keyId ||
    run.checkpoint.suspension ||
    run.checkpoint.parentStepId ||
    run.metadata['oaa.parent_run_id'] ||
    run.metadata['oaa.workflow_execution'] ||
    run.output.length ||
    run.usage !== null
  )
    return false;
  const events = store
    .prepare('SELECT type FROM events WHERE run_id=? ORDER BY id LIMIT 2')
    .all(run.id);
  return events.length === 1 && events[0]?.type === 'response.created';
}

function scopedParent(store: Statements, child: Run, id: string) {
  const parent = store.prepare('SELECT owner,subject,status FROM runs WHERE id=?').get(id);
  return parent?.owner === child.owner &&
    (parent.subject ?? LEGACY_SUBJECT) === (child.subject ?? LEGACY_SUBJECT)
    ? parent
    : undefined;
}
/** Link a freshly created child without publishing the provisional step to observers. */
export function linkDelegateStart(
  store: Statements & {
    getStep(id: string): ExecutionStep | undefined;
    step(value: ExecutionStep): void;
  },
  child: Run,
  { step, depth }: ParentStepStart,
): EventInput {
  const parent = scopedParent(store, child, step.runId);
  const current = store.getStep(step.id);
  if (
    !parent ||
    !active.has(String(parent.status)) ||
    child.metadata['oaa.parent_run_id'] !== step.runId ||
    child.metadata['oaa.delegate_name'] !== step.name ||
    step.id !== child.checkpoint.parentStepId ||
    depth !== child.checkpoint.delegationDepth ||
    current?.childRunId !== step.childRunId ||
    (current && (current.name !== step.name || current.callId !== step.callId)) ||
    current?.status === 'completed' ||
    current?.status === 'uncertain'
  )
    throw new Fault(
      'invalid_step_checkpoint',
      'The delegate no longer matches its active parent step.',
      409,
    );
  store.step({ ...step, status: 'running', childRunId: child.id });
  return {
    type: 'subagent.started',
    data: {
      step_id: step.id,
      delegate: step.name,
      target_agent: child.agentId,
      depth,
      child_run_id: child.id,
    },
  };
}

/** Legacy queues have no parentStepId. Search only that parent's steps, never guess from an agent name. */
export function delegateRecoveryBlock(
  store: Statements,
  child: Run,
  requireActive = true,
): 'inactive' | 'unlinked' | undefined {
  const parentId = child.metadata['oaa.parent_run_id'],
    stepId = child.checkpoint.parentStepId;
  if (!parentId) return stepId ? 'unlinked' : undefined;
  const parent = scopedParent(store, child, parentId);
  if (!parent || (requireActive && !active.has(String(parent.status)))) return 'inactive';
  const name = child.metadata['oaa.delegate_name'];
  if (!stepId && !name) return undefined;
  if (!name) return 'unlinked';
  const match =
    "json_extract(payload,'$.childRunId')=? AND json_extract(payload,'$.name')=? AND json_extract(payload,'$.status') IN ('pending','running')";
  const found = stepId
    ? store
        .prepare(`SELECT 1 FROM steps WHERE id=? AND run_id=? AND ${match}`)
        .get(stepId, parentId, child.id, name)
    : store
        .prepare(`SELECT 1 FROM steps WHERE run_id=? AND ${match} LIMIT 1`)
        .get(parentId, child.id, name);
  return found ? undefined : 'unlinked';
}
