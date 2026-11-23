import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isRegistrationBoundary, PendingTerminalCommit } from './terminal-publication.js';
import {
  LEGACY_SUBJECT,
  terminal,
  type ExecutionStep,
  type Run,
  type RunEvent,
  type Usage,
} from '../core/contracts.js';
import { Fault, StepCheckpointFailure } from '../core/util.js';
import { isWriteUnavailable } from './checkpoint.js';
import { checkpointProof, encodeCheckpointEvents } from './checkpoint-proof.js';
import type { FileWriter } from './file-writer.js';
import { tryBeginWrite } from './write-lock.js';
import { finishOutput, type EventInput } from './output.js';

type Storage = { db: DatabaseSync; prepare(sql: string): StatementSync };
type StepIssue = {
  step: ExecutionStep;
  confirm?: () => boolean;
  originalDispatchScope?: () => boolean;
  notExecuted?: (row: ExecutionStep) => boolean;
};
const unsettled = new WeakMap<Run, Map<string, StepIssue>>();
export const hasUnconfirmedSteps = (run: Run) => unsettled.has(run);

export class UnconfirmedStepCommit extends StepCheckpointFailure {
  constructor(readonly confirm?: () => boolean) {
    super(
      'The step commit could not be confirmed. Reconcile its stored outcome before resuming.',
      true,
    );
  }
}
function quarantineStep(
  run: Run,
  step: ExecutionStep,
  confirm?: () => boolean,
): UnconfirmedStepCommit {
  let pending = unsettled.get(run);
  if (!pending) unsettled.set(run, (pending = new Map()));
  if (!pending.has(step.id))
    pending.set(step.id, { step: { ...step, result: undefined }, confirm });
  return new UnconfirmedStepCommit();
}
export function clearStepIssues(run: Run) {
  unsettled.delete(run);
}
/** No new dispatch occurred. Preserve the current row instead of fabricating a failed effect. */
export function retainRefusedStep(
  run: Run,
  step: ExecutionStep,
  originalDispatchScope: () => boolean,
  notExecuted?: (row: ExecutionStep) => boolean,
) {
  let pending = unsettled.get(run);
  if (!pending) unsettled.set(run, (pending = new Map()));
  if (!pending.has(step.id))
    pending.set(step.id, {
      step: { ...step, result: undefined },
      originalDispatchScope,
      notExecuted,
    });
}

export function writeStepRow(store: Storage, step: ExecutionStep, payload = JSON.stringify(step)) {
  const changed = store
    .prepare(
      'INSERT INTO steps VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE steps.run_id=excluded.run_id',
    )
    .run(step.id, step.runId, payload);
  if (!changed.changes)
    throw new Fault('step_scope_mismatch', 'Step identity belongs to another run.', 403);
}

export function withStepWriter(
  writer: FileWriter,
  run: Run,
  step: ExecutionStep,
  work: () => void,
  invalidate: () => void,
  quarantineFailure = false,
) {
  const failed = (e: unknown): never => {
    if (e instanceof PendingTerminalCommit && isRegistrationBoundary(e.boundary)) throw e;
    if (
      quarantineFailure ||
      e instanceof UnconfirmedStepCommit ||
      (e instanceof Fault && e.code === 'shutting_down')
    ) {
      invalidate();
      throw quarantineStep(run, step, e instanceof UnconfirmedStepCommit ? e.confirm : undefined);
    }
    throw e;
  };
  try {
    const pending = writer.checkpoint(run.owner, () => {
      if (hasUnconfirmedSteps(run)) throw new UnconfirmedStepCommit();
      try {
        work();
      } catch (error) {
        failed(error);
      }
    });
    return pending?.catch(failed);
  } catch (e) {
    return failed(e);
  }
}

export function latestStepArtifacts(store: Storage, run: Run, step: ExecutionStep, ids: string[]) {
  const row = store
    .prepare(
      `SELECT r.owner,r.subject,r.agent_id,json_extract(r.payload,'$.digest') AS digest,r.session_id,r.status,json_extract(r.payload,'$.artifactIds') AS artifacts,
    s.run_id AS step_run,s.payload AS step_payload FROM runs r LEFT JOIN steps s ON s.id=? WHERE r.id=?`,
    )
    .get(step.id, run.id);
  if (
    !row ||
    row.owner !== run.owner ||
    row.subject !== (run.subject ?? LEGACY_SUBJECT) ||
    row.agent_id !== run.agentId ||
    row.digest !== run.digest ||
    row.session_id !== run.sessionId ||
    terminal(run.status) ||
    !['queued', 'in_progress', 'requires_action'].includes(String(row.status))
  )
    throw new Fault(
      'invalid_step_checkpoint',
      'The active run no longer owns this completion.',
      409,
    );
  if (row.step_payload) {
    const prior = JSON.parse(String(row.step_payload)) as ExecutionStep;
    // A resumed parent can reuse its already-completed child without dispatching it again.
    const resumedChild =
      prior.status === 'failed' &&
      step.childRunId &&
      prior.childRunId === step.childRunId &&
      store
        .prepare(
          `SELECT 1 FROM runs WHERE id=? AND owner=? AND subject=? AND status='completed'
        AND json_extract(payload,'$.metadata."oaa.parent_run_id"')=? AND json_extract(payload,'$.metadata."oaa.delegate_name"')=?
        AND coalesce(json_extract(payload,'$.checkpoint.parentStepId'),?)=?`,
        )
        .get(
          step.childRunId,
          run.owner,
          run.subject ?? LEGACY_SUBJECT,
          run.id,
          step.name,
          step.id,
          step.id,
        );
    if (
      row.step_run !== run.id ||
      prior.runId !== run.id ||
      prior.id !== step.id ||
      prior.callId !== step.callId ||
      prior.name !== step.name ||
      prior.effect !== step.effect ||
      (!['pending', 'running'].includes(prior.status) && !resumedChild)
    )
      throw new Fault(
        'invalid_step_checkpoint',
        'The step no longer accepts this completion.',
        409,
      );
  }
  return [...new Set<string>([...JSON.parse(String(row.artifacts)), ...run.artifactIds, ...ids])];
}

/** Use durable evidence, not the caller's pre-COMMIT snapshot. Never replace result bytes
 * or child IDs with a guessed failure. The ordinary operator reconciliation gate owns release. */
export function interruptUnconfirmedSteps(
  store: Storage & {
    run(id: string, owner: string): Run;
    getStep(id: string): ExecutionStep | undefined;
    terminalPublications: { detachedRun(id: string): Fault };
  },
  run: Run,
  write: (steps: ExecutionStep[], events: EventInput[]) => void,
) {
  const issues = unsettled.get(run)!;
  const status = run.status,
    error = run.error;
  tryBeginWrite(store.db, Number(store.prepare('PRAGMA busy_timeout').get()!.timeout));
  try {
    for (const issue of issues.values()) {
      if (!issue.originalDispatchScope) continue;
      let owned = false;
      try {
        owned = issue.originalDispatchScope();
      } catch (e) {
        if (isWriteUnavailable(e)) throw e;
      }
      if (!owned) {
        // The old task must not interrupt, settle, or expose a different durable run generation.
        store.db.exec('ROLLBACK');
        clearStepIssues(run);
        throw store.terminalPublications.detachedRun(run.id);
      }
    }
    const saved = store.run(run.id, run.owner);
    if (terminal(saved.status)) {
      store.db.exec('ROLLBACK');
      Object.assign(run, saved);
      clearStepIssues(run);
      return;
    }
    const failed: ExecutionStep[] = [];
    let foreign = false,
      existingUncertain = false;
    for (const { step, confirm, originalDispatchScope, notExecuted } of issues.values()) {
      try {
        if (confirm?.()) continue;
      } catch {
        /* No success receipt from an unreadable witness. */
      }
      const row = store.prepare('SELECT run_id,payload FROM steps WHERE id=?').get(step.id);
      const durable =
        row?.run_id === run.id ? (JSON.parse(String(row.payload)) as ExecutionStep) : undefined;
      if (row && (row.run_id !== run.id || durable?.runId !== run.id || durable?.id !== step.id)) {
        foreign = true;
        continue;
      }
      if (originalDispatchScope && durable?.status !== 'running') {
        existingUncertain ||= durable?.status === 'uncertain';
        continue;
      }
      if (durable && notExecuted?.(durable)) {
        failed.push({
          ...durable,
          status: 'failed',
          error: 'not_executed: invalid_step_checkpoint',
        });
        continue;
      }
      failed.push({ ...(durable ?? step), status: 'uncertain', error: 'step_checkpoint_failed' });
    }
    Object.assign(run, saved, { status, error });
    delete run.checkpoint.suspension;
    if (foreign) {
      run.status = 'failed';
      run.error = {
        code: 'step_scope_mismatch',
        message:
          'The stored step identity conflicts with this run. Repair the catalog before retrying.',
      };
    } else if (
      !existingUncertain &&
      error?.code === 'effect_outcome_unknown' &&
      [...issues.values()].every((i) => i.originalDispatchScope) &&
      !failed.some((s) => s.status === 'uncertain')
    ) {
      run.error = {
        code: 'invalid_step_checkpoint',
        message:
          'Dispatch was refused. The current stored evidence was retained; this attempt did not execute the worker.',
      };
    } else if (!failed.length && !existingUncertain && error?.code === 'effect_outcome_unknown') {
      run.error = {
        code: 'step_checkpoint_failed',
        message: 'The saved step was verified after execution stopped.',
      };
    }
    write(
      failed,
      run.output.flatMap((m, i) =>
        !m.status || m.status === 'in_progress' ? finishOutput(m, i, 'incomplete') : [],
      ),
    );
  } catch (e) {
    if (store.db.isTransaction) store.db.exec('ROLLBACK');
    throw e;
  }
}

export function combinedUsage(current: Usage | null, delta?: Usage | null): Usage | null {
  if (!delta) return current;
  return {
    ...current,
    input_tokens: (current?.input_tokens ?? 0) + delta.input_tokens,
    output_tokens: (current?.output_tokens ?? 0) + delta.output_tokens,
    total_tokens: (current?.total_tokens ?? 0) + delta.total_tokens,
  };
}

/** All facts are checked in the same SQLite snapshot, including the particular event IDs.
 * Reconciliation never inserts another event or re-executes the producer. */
export function commitStep(
  store: Storage,
  run: Run,
  step: ExecutionStep,
  snapshot: string,
  summary: string,
  events: RunEvent[],
  artifactIds: string[],
) {
  const matches = checkpointProof(store, run, snapshot, summary, encodeCheckpointEvents(events), {
    step,
    artifacts: artifactIds,
  });
  if (!matches())
    throw new Fault(
      'step_checkpoint_failed',
      'Incomplete step checkpoint; the transaction was not committed.',
      500,
    );
  try {
    store.db.exec('COMMIT');
  } catch (error) {
    if (store.db.isTransaction) throw error;
    if (isWriteUnavailable(error)) {
      try {
        if (matches()) return;
      } catch {
        /* Unreadable is not evidence of rollback. */
      }
    }
    throw new UnconfirmedStepCommit(matches);
  }
  if (store.db.isTransaction)
    throw new Fault(
      'step_checkpoint_failed',
      'The step checkpoint transaction is still open.',
      500,
    );
}
