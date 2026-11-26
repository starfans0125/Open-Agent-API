import { ElapsedRunDeadline, Fault, faultOf, StepCheckpointFailure } from '../core/util.js';
import { ApprovalSuspension, SchedulingSuspension } from '../core/suspension.js';
import type { GraphStep } from './graph-schema.js';

// A whole-run interruption or an unconfirmed effect must not become a per-step retry or fallback.
export const stopInvocation = (err: unknown, signal: AbortSignal) =>
  signal.aborted ||
  err instanceof ApprovalSuspension ||
  err instanceof SchedulingSuspension ||
  err instanceof ElapsedRunDeadline ||
  err instanceof StepCheckpointFailure ||
  faultOf(err).uncertain === true;

/** 执行一个叶子步骤。第三个参数是这一次尝试的中止信号：整个运行中止或本步骤超时都会触发。 */
export type GraphLeafExecutor = (
  step: GraphStep,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

export async function invokeWithTimeout(
  step: GraphStep,
  args: Record<string, unknown>,
  signal: AbortSignal,
  execute: GraphLeafExecutor,
): Promise<unknown> {
  if (step.timeout_ms === undefined) return execute(step, args, signal);
  const attempt = new AbortController();
  const forward = () => attempt.abort();
  signal.addEventListener('abort', forward, { once: true });
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    attempt.abort();
  }, step.timeout_ms);
  try {
    return await execute(step, args, attempt.signal);
  } catch (err) {
    // 超时把这次尝试中止了：报成明确的超时，而不是笼统的「已取消」。
    if (expired && !stopInvocation(err, signal))
      throw new Fault(
        'step_timeout',
        `Step '${step.id}' exceeded its ${step.timeout_ms} ms timeout.`,
        504,
      );
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', forward);
  }
}
