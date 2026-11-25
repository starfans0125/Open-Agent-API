import type { ExecutionStep } from '../core/contracts.js';

/** An advertised planning mode on a generic adapter is not proof of read-only effects. */
export function planningEffect(engine: string): 'read' | 'unknown' {
  return ['kernel', 'claude', 'codex', 'antigravity'].includes(engine) ? 'read' : 'unknown';
}

export function adapterPlanningRecoveryStep(step: ExecutionStep): ExecutionStep | undefined {
  if (step.callId !== 'native' || !step.name.startsWith('adapter/') || step.status === 'completed')
    return undefined;
  const mayHaveStarted =
    step.status === 'running' ||
    step.status === 'uncertain' ||
    step.startedAt !== undefined ||
    step.nodeId !== undefined;
  if (step.effect === 'unknown' && step.status === 'failed' && mayHaveStarted)
    return { ...step, status: 'uncertain' };
  if (step.effect !== 'read') return undefined;
  return { ...step, effect: 'unknown', status: mayHaveStarted ? 'uncertain' : step.status };
}

export function interruptRunningStep(step: ExecutionStep): ExecutionStep {
  return (
    adapterPlanningRecoveryStep(step) ?? {
      ...step,
      status: step.effect === 'write' || step.effect === 'unknown' ? 'uncertain' : 'pending',
    }
  );
}

export function recoveryNeedsReconciliation(
  store: { batchSteps(items: { step: ExecutionStep }[]): void },
  steps: ExecutionStep[],
): boolean {
  const corrected = steps.flatMap((step) => {
    const update = adapterPlanningRecoveryStep(step);
    return update ? [{ step: update }] : [];
  });
  if (corrected.length) store.batchSteps(corrected);
  return (
    steps.some((step) => step.status === 'uncertain') ||
    corrected.some(({ step }) => step.status === 'uncertain')
  );
}
