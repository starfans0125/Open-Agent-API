/** 运行的生命周期：启动恢复、结束释放（含 BYOK 密钥）、取消、恢复、核对、等待。 */
import type { Principal, Run } from '../core/contracts.js';
import {
  allowedExecution,
  executionPermits,
  principalSubject,
  terminal,
  visibleSubject,
} from '../core/contracts.js';
import { responseObject } from './response-object.js';
import { Fault } from '../core/util.js';
import { terminalNotice } from '../store/terminal-publication.js';
import { isTerminalEvent } from '../core/events.js';
import type { KernelRuntime } from './runtime.js';
import { authorize, checkProviderKey } from './submission.js';
import { rememberProjectResult } from './project-memory.js';
import { recoverDurable } from './durability.js';
import { supportsReasoning } from '../fabric/model-pool.js';
import { workflowAllowsChildRecovery } from '../store/task-workflows.js';
import {
  delegateRecoveryBlock,
  UnconfirmedRunCommit,
  unstartedRootAdmission,
} from '../store/run-creation.js';
import { checkAccessPolicy } from './access-policy.js';
import { registrationIsIntact } from '../store/parked-decisions.js';
import { recoveryNeedsReconciliation } from '../store/step-recovery.js';

export function start(rt: KernelRuntime): void {
  recoverDurable(rt, (principal, id) => resume(rt, principal, id, undefined, 'automatic'));
  const cancelMismatchedChild = (run: Run) => {
    if (
      !run.metadata['oaa.parent_run_id'] ||
      rt.store.terminalPublications.issue(run.id) ||
      !registrationIsIntact(rt.store, run)
    )
      return false;
    const blocked = delegateRecoveryBlock(rt.store, run);
    if (!blocked) return false;
    finishOrphan(rt, run, blocked === 'unlinked');
    return true;
  };
  for (const run of rt.store.recoveryRuns(['queued', 'requires_action'], cancelMismatchedChild)) {
    if (
      rt.store.terminalPublications.issue(run.id) ||
      (run.status === 'queued' && !registrationIsIntact(rt.store, run))
    ) {
      rt.auth()?.rejoinKeyRun(run.checkpoint.keyId, run.id);
      continue;
    }
    const blocked = delegateRecoveryBlock(rt.store, run);
    if (blocked || !workflowAllowsChildRecovery(rt.store, run)) {
      finishOrphan(rt, run, blocked === 'unlinked');
      continue;
    }
    if (run.checkpoint.byok && !rt.byokKeys.has(run.id) && unstartedRootAdmission(rt.store, run)) {
      rt.auth()?.rejoinKeyRun(run.checkpoint.keyId, run.id);
      continue;
    }
    rt.admission.enqueue(run.id);
    // 进程内的密钥并发计数不持久化：重启后重新入队的运行重新计入（不增加已用运行次数）。
    rt.auth()?.rejoinKeyRun(run.checkpoint.keyId, run.id);
    if (run.checkpoint.suspension) {
      rt.admission.parked.set(run.id, undefined);
      rt.admission.scheduleParked(run.id);
    }
  }
  rt.admission.pump();
}
/** 父运行已经不活跃的排队子运行：不再执行（queued 不能直接到 interrupted，以 cancelled 结束）。 */
export function finishOrphan(rt: KernelRuntime, run: Run, unlinked = false): void {
  run.status = 'cancelled';
  run.error = {
    code: 'parent_interrupted',
    message: unlinked
      ? 'No active parent step confirms this queued sub-agent; it was not started.'
      : 'The parent run is no longer active; this queued sub-agent run was not started.',
  };
  delete run.checkpoint.suspension;
  rt.store.checkpointActions(
    run,
    'expire',
    [],
    (view) => ({
      type: 'response.cancelled',
      data: { response: responseObject(view) },
    }),
    undefined,
    () => releaseRun(rt, run),
  );
}
export function releaseRun(rt: KernelRuntime, run: Run): void {
  if (run.status === 'completed') rememberProjectResult(rt.store, run);
  rt.hub.releaseRun(run.id);
  // 运行已终态却还有等待中的步骤（审批被拒、等待中取消或超时）：它们不会再执行，标为
  // failed 并写明原因。中断的运行可以恢复，步骤保持原样。
  if (terminal(run.status)) {
    const reason = run.error?.code ?? run.status;
    const stale = rt.store.steps(run.id).filter((step) => step.status === 'pending');
    if (stale.length)
      rt.store.batchSteps(
        stale.map((step) => ({
          step: { ...step, status: 'failed' as const, error: `not_executed: ${reason}` },
        })),
      );
  }
  forgetProviderKey(rt, run.id, run.status);
  rt.auth()?.finishKeyRun(
    run.checkpoint.keyId,
    run.owner,
    run.id,
    run.usage?.total_tokens ?? 0,
    run.status,
  );
}
/** Drop a run's caller key when it finishes; an interrupted run keeps it for one hour. */
export function forgetProviderKey(rt: KernelRuntime, runId: string, status: Run['status']): void {
  if (!rt.byokKeys.has(runId)) return;
  clearTimeout(rt.byokExpiry.get(runId));
  rt.byokExpiry.delete(runId);
  if (status !== 'interrupted') {
    rt.byokKeys.delete(runId);
    return;
  }
  const timer = setTimeout(() => {
    rt.byokKeys.delete(runId);
    rt.byokExpiry.delete(runId);
  }, 3_600_000);
  timer.unref();
  rt.byokExpiry.set(runId, timer);
}
export async function cancel(rt: KernelRuntime, principal: Principal, runId: string): Promise<Run> {
  const run = rt.store.run(runId, principal.owner, visibleSubject(principal));
  authorize(principal, run.agentId, 'invoke');
  const boundary = rt.store.terminalPublications.issue(runId)?.boundary;
  const controller = rt.controllers.get(runId);
  const decision = rt.store.actionWrites.held(run);
  const wake =
    rt.admission.wakes.cancel(run) ??
    (decision && run.checkpoint.suspension && !controller
      ? rt.admission.wakes.cancelDecision(run, decision.fence)
      : undefined);
  if (decision) {
    decision.abort();
    controller?.abort();
  }
  if (
    boundary === 'start' ||
    boundary === 'model' ||
    boundary === 'output' ||
    boundary === 'caller' ||
    boundary === 'opening' ||
    boundary === 'suspension'
  )
    controller?.abort();
  rt.store.terminalPublications.requireConfirmed(runId);
  if (wake) {
    await wake;
    rt.store.terminalPublications.requireConfirmed(runId);
    return rt.store.run(runId, principal.owner, visibleSubject(principal));
  }
  if (terminal(run.status)) return run;
  if (
    run.status === 'queued' &&
    !controller &&
    !rt.admission.tasks.has(runId) &&
    !rt.admission.starting.has(runId)
  ) {
    rt.admission.finishParked(run, 'cancelled');
    return run;
  }
  if (run.checkpoint.suspension && !controller && !rt.admission.tasks.has(runId)) {
    rt.admission.finishParked(
      run,
      'cancelled',
      'cancelled',
      'Execution was cancelled while awaiting approval.',
    );
    return run;
  }
  const task = rt.admission.tasks.get(runId);
  // 进行中却不在本进程执行（数据不一致，或别的进程持有它）：明确拒绝，而不是假装已受理。
  if (!task && !controller)
    throw new Fault(
      'run_not_attached',
      'This response is not executing in this gateway process, so it cannot be cancelled here.',
      409,
    );
  controller?.abort();
  // A synchronous start observer can cancel before Admission.pump has installed its task.
  await (task ?? Promise.resolve().then(() => rt.admission.tasks.get(runId)));
  rt.store.terminalPublications.requireConfirmed(runId);
  return rt.store.run(runId, principal.owner, visibleSubject(principal));
}
function checkResumeProviderKey(rt: KernelRuntime, run: Run, providerKey?: string) {
  if (providerKey !== undefined) {
    checkProviderKey(providerKey);
    if (!run.checkpoint.byok)
      throw new Fault(
        'byok_not_supported',
        'This run does not use a caller-supplied provider key.',
        400,
      );
  } else if (run.checkpoint.byok && !rt.byokKeys.has(run.id)) {
    throw new Fault(
      'byok_key_required',
      'This run uses a caller-supplied provider key; resume it with the X-OAA-Provider-Key header.',
      409,
    );
  }
}

function enqueueRecovered(rt: KernelRuntime, runId: string, providerKey?: string) {
  if (providerKey !== undefined) {
    clearTimeout(rt.byokExpiry.get(runId));
    rt.byokExpiry.delete(runId);
    rt.byokKeys.set(runId, providerKey);
  }
  rt.admission.enqueue(runId);
  setImmediate(() => rt.admission.pump());
}

function resumeUnstarted(rt: KernelRuntime, principal: Principal, run: Run, providerKey?: string) {
  const { id, checkpoint } = run;
  const { admission } = rt;
  if (rt.store.db.isTransaction || rt.store.accountingReadbacks.has(id))
    throw new UnconfirmedRunCommit(id);
  const auth = rt.auth();
  if (
    !auth ||
    rt.controllers.has(id) ||
    admission.queue.has(id) ||
    admission.tasks.has(id) ||
    admission.starting.has(id) ||
    admission.parked.has(id) ||
    !unstartedRootAdmission(rt.store, run)
  )
    throw new Fault('not_resumable', 'This queued response cannot be started through resume.', 409);
  const { principal: current, attach } = auth.prepareQueuedRecovery(principal, run);
  authorize(current, run.agentId, 'invoke');
  const covers = <T>(saved: readonly T[], allowed: readonly T[]) =>
    saved.every((value) => allowed.includes(value));
  const currentExecution = allowedExecution(current);
  const modes = current.connection?.allowedModes;
  // Keep the immutable run snapshot, but never revive grants that the key no longer carries.
  if (
    principalSubject(current) !== run.subject ||
    !checkpoint.execution ||
    !executionPermits(currentExecution, checkpoint.execution) ||
    !checkpoint.grantedAgents ||
    (!current.agents.includes('*') && !covers(checkpoint.grantedAgents, current.agents)) ||
    (currentExecution !== 'host' &&
      !covers(checkpoint.hostAgents ?? [], current.hostAgents ?? [])) ||
    (modes && (!checkpoint.toolGrants || !covers(checkpoint.toolGrants, modes))) ||
    ((current.accountId || current.externalCaller || current.connection?.audience === 'external') &&
      !checkpoint.externalCaller)
  )
    throw new Fault(
      'scope_denied',
      "The API key no longer grants this queued response's execution policy.",
      403,
    );
  const bundle = rt.store.bundle(run.owner, run.agentId, run.digest);
  checkAccessPolicy(bundle.agent, current, run.metadata);
  checkResumeProviderKey(rt, run, providerKey);
  attach();
  enqueueRecovered(rt, id, providerKey);
  return run;
}

export function resume(
  rt: KernelRuntime,
  principal: Principal,
  runId: string,
  providerKey?: string,
  mode: 'operator' | 'automatic' = 'operator',
): Run {
  if (rt.closing()) throw new Fault('shutting_down', 'Gateway is shutting down.', 503);
  const run = rt.store.run(runId, principal.owner, visibleSubject(principal));
  authorize(principal, run.agentId, 'invoke');
  rt.store.terminalPublications.requireConfirmed(runId);
  if (run.status === 'queued' && mode === 'operator')
    return resumeUnstarted(rt, principal, run, providerKey);
  if (run.status !== 'interrupted')
    throw new Fault('not_resumable', 'This response is not eligible for resume.', 409);
  checkResumeProviderKey(rt, run, providerKey);
  const steps = rt.store.steps(runId);
  if (steps.some((s) => s.status === 'uncertain'))
    throw new Fault(
      'reconciliation_required',
      'Resolve uncertain side effects before resuming.',
      409,
    );
  const bundle = rt.store.bundle(run.owner, run.agentId, run.digest);
  if (
    bundle.agent.engine !== 'kernel' &&
    !(
      run.metadata['oaa.tools_disabled'] === 'true' &&
      supportsReasoning(rt.hub, run.owner, bundle.agent)
    )
  )
    throw new Fault(
      'native_resume_unsupported',
      'Interrupted native runs are not automatically replayed.',
      409,
    );
  // 与提交相同的资格检查，针对运行所属的密钥与账号（发起恢复的可能是 owner 的管理员密钥）。
  // 不通过时抛出，运行保持 interrupted，没有任何写入。
  rt.auth()?.checkResume(principal, {
    id: run.id,
    owner: run.owner,
    agentId: run.agentId,
    ...(run.checkpoint.keyId ? { keyId: run.checkpoint.keyId } : {}),
  });
  if (recoveryNeedsReconciliation(rt.store, steps))
    throw new Fault(
      'reconciliation_required',
      'Resolve uncertain side effects before resuming.',
      409,
    );
  run.status = 'queued';
  run.error = null;
  delete run.checkpoint.suspension;
  if (!run.checkpoint.durability) delete run.checkpoint.deadlineAt;
  if (mode === 'automatic' && run.checkpoint.durability) {
    run.checkpoint.durability.attempts++;
    run.metadata['oaa.recovery'] = 'resumed';
  }
  rt.store.save(run, () => {
    const account = rt.auth()?.stageRejoinKeyRun(run.checkpoint.keyId, runId);
    return () => {
      account?.();
      enqueueRecovered(rt, runId, providerKey);
    };
  });
  return run;
}
export function reconcile(
  rt: KernelRuntime,
  principal: Principal,
  runId: string,
  stepId: string,
  outcome: 'completed' | 'not_executed',
  value: unknown,
): void {
  const run = rt.store.run(runId, principal.owner, visibleSubject(principal));
  authorize(principal, run.agentId, 'approve');
  const step = rt.store.getStep(stepId);
  if (!step || step.runId !== runId || step.status !== 'uncertain' || run.status !== 'interrupted')
    throw new Fault(
      'invalid_reconciliation',
      'No uncertain interrupted step matches this request.',
      409,
    );
  step.status = outcome === 'completed' ? 'completed' : 'pending';
  step.result = outcome === 'completed' ? { value } : undefined;
  // 委托步骤核对为「未执行」：不再挂回原来的子运行，恢复时重新委托。
  if (outcome !== 'completed') delete step.childRunId;
  rt.store.step(step, {
    type: 'step.reconciled',
    data: {
      step_id: stepId,
      outcome,
      actor: principal.name,
      evidence: 'operator_assertion',
    },
  });
}
export async function wait(
  rt: KernelRuntime,
  runId: string,
  includeActions = false,
  signal?: AbortSignal,
): Promise<Run> {
  return new Promise<Run>((resolve, reject) => {
    const cleanup = () => {
      rt.store.events.off(runId, onEvent);
      rt.store.events.off(terminalNotice(runId), onUnconfirmed);
      rt.shutdown.signal.removeEventListener('abort', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const check = () => {
      try {
        const issue = rt.store.terminalPublications.issue(runId);
        if (issue) return onUnconfirmed(issue);
        const run = rt.store.run(runId);
        if (terminal(run.status) || (includeActions && run.status === 'requires_action')) {
          cleanup();
          resolve(run);
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const onEvent = (event: { type: string }) => {
      if (isTerminalEvent(event.type) || (includeActions && event.type === 'run.requires_action'))
        check();
    };
    const onClose = () => {
      cleanup();
      reject(new Fault('shutting_down', 'Gateway is shutting down.', 503));
    };
    const onUnconfirmed = (fault: Fault) => {
      cleanup();
      reject(fault);
    };
    const onAbort = () => {
      cleanup();
      reject(
        signal?.reason instanceof Fault
          ? signal.reason
          : new Fault(
              'wait_cancelled',
              'Waiting was cancelled; the accepted run was not cancelled.',
              499,
            ),
      );
    };
    rt.store.events.on(runId, onEvent);
    rt.store.events.on(terminalNotice(runId), onUnconfirmed);
    rt.shutdown.signal.addEventListener('abort', onClose, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (rt.shutdown.signal.aborted) onClose();
    else if (signal?.aborted) onAbort();
    else check();
  });
}
