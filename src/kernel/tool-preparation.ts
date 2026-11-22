import type { AgentBundle, Run, ToolCall, ExecutionStep } from '../core/contracts.js';
import type { EventInput } from '../store/output.js';
import { stepIdFor } from './run-state.js';
import type { KernelRuntime } from './runtime.js';

/** Every drive in the same window waits for its one durable queued batch before starting a tool. */
export function prepareToolWindow(
  rt: KernelRuntime,
  run: Run,
  bundle: AgentBundle,
  calls: ToolCall[],
  from: number,
  limit: number,
  signal: AbortSignal,
) {
  const batch = calls.slice(from, from + limit);
  if (batch.length < 2) return;
  const batchItems: { step: ExecutionStep; event?: EventInput }[] = [];
  for (const call of batch) {
    const binding = bundle.agent.tools.find((t) => t.name === call.name);
    if (!binding || binding.capability.requiresApproval || call.name === 'execute_graph') continue;
    const stepId = stepIdFor(run.id, run.checkpoint.turn, call.id);
    if (rt.store.getStep(stepId)) continue;
    batchItems.push({
      step: {
        id: stepId,
        runId: run.id,
        callId: call.id,
        name: call.name,
        effect: binding.capability.effect,
        status: 'pending',
        arguments: call.arguments,
      },
      event: {
        type: 'tool.queued',
        data: { step_id: stepId, tool: call.name, effect: binding.capability.effect },
      },
    });
  }
  if (batchItems.length > 1) return rt.store.prepareSteps(run, batchItems, signal);
}
