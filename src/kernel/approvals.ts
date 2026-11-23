/** 审批：等待与复用审批决定、过期未决审批、处理调用方的决定。 */
import type { Principal, Run } from '../core/contracts.js';
import { terminal, visibleSubject } from '../core/contracts.js';
import type { Approval } from '../store/store.js';
import { findStepApproval, pendingWaiter } from '../store/approval-rows.js';
import { confirmedApproval } from '../store/approval-evidence.js';
import {
  afterRegistration,
  isActionBoundary,
  type PendingTerminalCommit,
} from '../store/terminal-publication.js';
import type { UploadGuard } from '../store/file-writer.js';
import { Fault, canonical, checkAbort, id } from '../core/util.js';
import { ApprovalSuspension } from '../core/suspension.js';
import type { KernelRuntime } from './runtime.js';
import { authorize } from './submission.js';

function readDecision(rt: KernelRuntime, run: Run, actionId: string) {
  try {
    const action = confirmedApproval(rt.store, run, actionId);
    if (action) return action;
  } catch {
    /* Unreadable consent is not permission to continue. */
  }
  throw rt.store.terminalPublications.detachedRun(run.id, 'decision');
}

export async function awaitApproval(
  rt: KernelRuntime,
  run: Run,
  stepId: string,
  kind: Approval['kind'],
  detail: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  checkAbort(signal);
  const ready = afterRegistration(rt.store.terminalPublications, run.id, () =>
    rt.store.terminalPublications.requireConfirmed(run.id),
  );
  if (ready) {
    await ready;
    checkAbort(signal);
  }
  const wanted = canonical(detail);
  const existing = findStepApproval(rt.store, run.id, stepId, (a) => {
    const { response: _legacyResponse, ...legacyDetail } = a.detail;
    const requested =
      a.kind === 'tool' && a.response === undefined && a.status !== 'pending'
        ? legacyDetail
        : a.detail;
    return canonical(requested) === wanted && ['approved', 'denied', 'pending'].includes(a.status);
  });
  if (
    existing &&
    existing.status !== 'pending' &&
    JSON.stringify(readDecision(rt, run, existing.id).action) !== JSON.stringify(existing)
  )
    throw rt.store.terminalPublications.detachedRun(run.id, 'decision');
  if (existing?.status === 'approved')
    return {
      ...(existing.response ?? (existing.detail.response as Record<string, unknown>) ?? {}),
      decision: 'approve',
    };
  if (existing?.status === 'denied') return { decision: 'deny' };
  const a: Approval = existing ?? {
    id: id('approval'),
    runId: run.id,
    owner: run.owner,
    stepId,
    kind,
    detail,
    status: 'pending',
    expiresAt: Date.now() + rt.limits.approvalTimeoutMs,
  };
  if (!existing) {
    const opened = rt.store.openApproval(run, a, signal);
    if (opened) await opened;
  }
  checkAbort(signal);
  if (kind === 'tool') {
    if (a.status === 'pending' && Date.now() >= a.expiresAt)
      throw new Fault('approval_expired', 'Approval deadline expired.', 409);
    throw new ApprovalSuspension([a.id]);
  }
  let answerSource: string | undefined;
  const confirmAnswer = () => {
    if (answerSource !== undefined && readDecision(rt, run, a.id).source !== answerSource)
      throw rt.store.terminalPublications.detachedRun(run.id, 'decision');
  };
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;
      let waitingFor: PendingTerminalCommit | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        rt.store.events.off(`approval:${a.id}`, check);
        signal.removeEventListener('abort', check);
      };
      const check = () => {
        if (settled) return;
        try {
          checkAbort(signal);
          const issue = rt.store.terminalPublications.issue(run.id);
          if (issue && isActionBoundary(issue.boundary)) {
            if (waitingFor !== issue) {
              waitingFor = issue;
              clearTimeout(timer);
              void issue.settlement.then((state) => {
                if (settled) return;
                if (state === 'stopped') {
                  settled = true;
                  cleanup();
                  reject(issue);
                } else check();
              });
            }
            return;
          }
          if (issue) throw issue;
          const { action: current, source } = readDecision(rt, run, a.id);
          if (current.status === 'pending' && Date.now() < a.expiresAt) return arm();
          if (current.status === 'approved' || current.status === 'denied') answerSource = source;
          settled = true;
          cleanup();
          if (current.status === 'approved')
            resolve({
              ...(current.response ?? (current.detail.response as Record<string, unknown>) ?? {}),
              decision: 'approve',
            });
          else if (current.status === 'denied') resolve({ decision: 'deny' });
          else {
            current.status = 'expired';
            rt.store.approval(current);
            reject(new Fault('approval_expired', 'Approval deadline expired.', 409));
          }
        } catch (error) {
          settled = true;
          cleanup();
          reject(error);
        }
      };
      // 计时器可能比 `Date.now()` 早到（单调时钟与墙上时钟不同步）：没到期就重新计时，不能停住。
      let timer: NodeJS.Timeout | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(check, Math.max(1, a.expiresAt - Date.now()));
      };
      rt.store.events.on(`approval:${a.id}`, check);
      signal.addEventListener('abort', check, { once: true });
      check();
    });
  } finally {
    // An aborted native run expires pending actions in its cooperative terminal transaction.
    // Do not block on a second writer, or revive it while its cancellation is outstanding.
    const issue = rt.store.terminalPublications.issue(run.id);
    if (
      !signal.aborted &&
      issue &&
      isActionBoundary(issue.boundary) &&
      (await issue.settlement) === 'stopped'
    )
      throw issue;
    if (!signal.aborted) {
      confirmAnswer();
      const current = rt.store.getApproval(a.id, run.owner);
      if (current.status === 'pending') {
        current.status = 'expired';
        rt.store.approval(current);
      }
      if (!terminal(run.status)) {
        run.status = pendingWaiter(rt.store, run.id) ? 'requires_action' : 'in_progress';
        rt.store.save(run);
      }
      // Synchronous approval and summary observers run before the worker receives its reply.
      confirmAnswer();
    }
    if (answerSource !== undefined) checkAbort(signal);
  }
}
/**
 * 发布策略 `approvals: 'auto'`：外部智能体的权限请求不进入 requires_action、不等待，直接落一条
 * 已批准的审批记录（`response: { auto: true }`）并发出 `approval.resolved`（actor `policy:auto`），
 * 每次自动批准都可在请求详情与事件里追溯。调用方先经 boundApprovalDetail 过滤超大详情。
 */
export function autoApprove(
  rt: KernelRuntime,
  run: Run,
  detail: Record<string, unknown>,
  options?: { stepId: string; kind: 'tool' | 'native' },
): Record<string, unknown> {
  const a: Approval = {
    id: id('approval'),
    runId: run.id,
    owner: run.owner,
    stepId: options?.stepId ?? `native:${id('action')}`,
    kind: options?.kind ?? 'native',
    detail,
    response: { auto: true },
    status: 'approved',
    expiresAt: Date.now(),
  };
  rt.store.approval(a, {
    type: 'approval.resolved',
    data: { approval_id: a.id, decision: 'approve', actor: 'policy:auto' },
  });
  return { decision: 'approve' };
}
export function decide(
  rt: KernelRuntime,
  principal: Principal,
  runId: string,
  approvalId: string,
  decision: 'approve' | 'deny',
  response: Record<string, unknown> = {},
  grant?: UploadGuard,
): void | Promise<void> {
  const run = rt.store.run(runId, principal.owner, visibleSubject(principal));
  authorize(principal, run.agentId, 'approve');
  if (
    ['owner', 'native'].includes(run.checkpoint.approvalAuthority ?? '') &&
    !principal.scopes.includes('admin')
  )
    throw new Fault(
      'scope_denied',
      'This publication requires publisher approval; a caller cannot grant it.',
      403,
    );
  const held = rt.store.terminalPublications.issue(runId);
  if (held?.boundary === 'opening' || held?.boundary === 'suspension') throw held;
  const a = rt.store.getApproval(approvalId, principal.owner);
  // 调用方工具的待办只能由调用方经桥接续接回传结果（docs/harness.md），任何入口都不能人工批准。
  if (a.runId === runId && a.kind === 'client_tool')
    throw new Fault(
      'action_kind_mismatch',
      'This action waits for the caller to return a tool result; it cannot be approved or denied here.',
      409,
    );
  if (a.runId === runId) rt.store.terminalPublications.requireConfirmed(runId);
  if (
    a.runId !== runId ||
    terminal(run.status) ||
    a.status !== 'pending' ||
    Date.now() >= a.expiresAt
  )
    throw new Fault('stale_approval', 'Approval is no longer pending.', 409);
  return rt.store.approvalDecisions.record(
    run,
    a,
    decision,
    response,
    principal.name,
    () => {
      if (rt.closing()) return;
      rt.admission.scheduleParked(runId);
      rt.admission.pump();
    },
    grant,
  );
}
