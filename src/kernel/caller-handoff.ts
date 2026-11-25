import type { Run } from '../core/contracts.js';
import { checkAbort } from '../core/util.js';
import { runActionScope } from '../store/action-writes.js';
import { confirmedApproval, type Approval } from '../store/approval-evidence.js';
import { pendingWaiter, pendingApprovalIds } from '../store/approval-rows.js';
import { verifyNativeReturn } from '../store/caller-receipt.js';
import { afterRegistration } from '../store/terminal-publication.js';
import type { Store } from '../store/store.js';

/** Check the durable caller output before handing it to a model or a waiting native adapter. */
export function callerAction(store: Store, run: Run, expected: Pick<Approval, 'id' | 'stepId'>) {
  let verified: ReturnType<typeof confirmedApproval>;
  try {
    verified = confirmedApproval(store, run, expected.id);
  } catch {
    /* Unreadable output is not a verified reply. */
  }
  if (verified?.action.kind === 'client_tool' && verified.action.stepId === expected.stepId)
    return { action: verified.action, raw: verified.source };
  throw store.terminalPublications.detachedRun(run.id, 'caller');
}
function adoptDelivery(store: Store, run: Run) {
  const saved = store.run(run.id, run.owner, run.subject);
  if (
    runActionScope(saved) !== runActionScope(run) ||
    !run.checkpoint.bridge ||
    !saved.checkpoint.bridge
  )
    throw store.terminalPublications.detachedRun(run.id, 'caller');
  run.checkpoint.bridge.delivered = saved.checkpoint.bridge.delivered;
  if (saved.checkpoint.toolChoice?.mode === 'none') run.checkpoint.toolChoice = { mode: 'none' };
}
export async function completeCallerStep(
  store: Store,
  run: Run,
  expected: Approval,
  signal: AbortSignal,
  native: boolean,
) {
  const original = callerAction(store, run, expected),
    step = store.getStep(expected.stepId);
  if (
    !step ||
    step.runId !== run.id ||
    original.action.status !== 'approved' ||
    JSON.stringify(original.action) !== JSON.stringify(expected)
  )
    throw store.terminalPublications.detachedRun(run.id, 'caller');
  const value = original.action.response?.output;
  const check = () => {
    checkAbort(signal);
    store.terminalPublications.requireConfirmed(run.id);
    if (callerAction(store, run, expected).raw !== original.raw)
      throw store.terminalPublications.detachedRun(run.id, 'caller');
  };
  const verify = () => {
    check();
    return native ? verifyNativeReturn(store, run, original.raw)?.then(check) : undefined;
  };
  if (native) await afterRegistration(store.terminalPublications, run.id, verify, true, signal);
  await afterRegistration(
    store.terminalPublications,
    run.id,
    () =>
      store.checkpointStep(
        run,
        { ...step, status: 'completed', result: { value }, error: undefined },
        { type: 'tool.completed', data: { step_id: step.id, node_id: 'caller', artifacts: [] } },
        [],
        undefined,
        () => {
          check();
          if (native) {
            adoptDelivery(store, run);
            run.status = pendingWaiter(store, run.id) ? 'requires_action' : 'in_progress';
          }
        },
      ),
    native,
    signal,
  );
  // Synchronous step or summary observers can cancel or replace a result before the adapter receives it.
  await afterRegistration(store.terminalPublications, run.id, verify, native, signal);
  return { value, raw: original.raw };
}
/** An expiry and a return can wait for the same SQLite writer. Re-read before failing the step. */
export async function failCallerWait(
  store: Store,
  run: Run,
  original: Approval,
  signal: AbortSignal,
  knownAbandoned = false,
): Promise<'retry' | 'abandoned' | 'timeout'> {
  let outcome: 'retry' | 'abandoned' | 'timeout' = 'retry';
  const guard = store.runCheckpoints.guard(run, signal);
  if (knownAbandoned) {
    guard();
    // New abandonment checkpoints already wrote the failed step in the same transaction.
    // Old expired actions are handled by the ordinary writer path below.
    const recorded = store
      .prepare(
        `SELECT 1 FROM steps WHERE id=? AND run_id=?
      AND json_extract(payload,'$.id')=id AND json_extract(payload,'$.runId')=run_id
      AND json_extract(payload,'$.callId')=?
      AND json_extract(payload,'$.status')='failed'
      AND json_extract(payload,'$.error')='client_tool_abandoned'`,
      )
      .get(original.stepId, run.id, String(original.detail.relay_call_id));
    if (recorded) return 'abandoned';
  }
  const wait = store.fileWriter.prepare(run.owner, guard, () => {
    guard();
    const { action } = callerAction(store, run, original);
    if (
      action.status === 'approved' ||
      (action.status === 'pending' && Date.now() < original.expiresAt)
    ) {
      store.db.exec('ROLLBACK');
      return;
    }
    const abandoned = action.status === 'expired' && action.response?.abandoned === true,
      step = store.getStep(original.stepId);
    if (!step || step.runId !== run.id || step.id !== original.stepId || step.status !== 'pending')
      throw store.terminalPublications.detachedRun(run.id, 'caller');
    adoptDelivery(store, run);
    const error = abandoned ? 'client_tool_abandoned' : 'client_tool_timeout';
    run.status = pendingApprovalIds(store, run.id).some((id) => id !== action.id)
      ? 'requires_action'
      : 'in_progress';
    store.step({ ...step, status: 'failed', error });
    store.checkpointActions(
      run,
      action.status === 'pending' ? [{ ...action, status: 'expired' }] : [],
      [{ type: 'tool.failed', data: { step_id: step.id, code: error, uncertain: false } }],
      undefined,
      undefined,
      undefined,
      'owned',
    );
    outcome = abandoned ? 'abandoned' : 'timeout';
  });
  if (wait) await wait;
  return outcome;
}
