import type { ModelResult, Usage } from '../core/contracts.js';
import { Fault, RunErrorFault } from '../core/util.js';
import { validateProviderState } from '../providers/provider-state.js';
import type { ModelContextWitness } from '../store/model-turns.js';
import { prepareToolPlan, type ToolPlanMessage } from './model-context.js';

type Decision =
  | { kind: 'invalid'; fault: Fault }
  | { kind: 'refused'; fault: Fault }
  | { kind: 'accepted'; message: ToolPlanMessage };

/** Detach the plan while the returned model result is in hand, before output or checkpoint writes can wait. */
export function captureModelAnswer(
  answer: ModelResult,
  admitted: ModelContextWitness,
  system: string,
  minimumSystem: () => string,
): { text: string; calls: number; usage: Usage | null; decision: Decision } {
  if (!answer || typeof answer.text !== 'string' || !Array.isArray(answer.calls))
    throw new Fault('invalid_model_result', 'Worker returned an invalid model result.', 502);
  const { text, calls, providerState, finish } = answer;
  const facts = { text, calls: calls.length, usage: answer.usage ? { ...answer.usage } : null };
  const message: ToolPlanMessage = {
    role: 'assistant',
    content: text,
    tool_calls: calls,
    providerItems: providerState ? undefined : answer.providerItems,
    ...(providerState ? { providerState } : {}),
  };
  let decision: Decision;
  if (finish === 'length') {
    decision = {
      kind: 'invalid',
      fault: new RunErrorFault('max_output_tokens', 'Model output was truncated.'),
    };
  } else if (
    calls.some(
      (c) => !c || typeof c.id !== 'string' || !c.id || typeof c.name !== 'string' || !c.name,
    ) ||
    new Set(calls.map((c) => c.id)).size !== calls.length
  ) {
    decision = {
      kind: 'invalid',
      fault: new Fault(
        'invalid_tool_calls',
        'Model returned duplicate or invalid tool call IDs.',
        502,
      ),
    };
  } else if (calls.length) {
    try {
      decision = {
        kind: 'accepted',
        message: prepareToolPlan(
          admitted,
          system,
          providerState ? system : minimumSystem(),
          message,
        ),
      };
    } catch (error) {
      if (
        !(error instanceof Fault) ||
        !['context_limit', 'invalid_tool_calls', 'invalid_model_result'].includes(error.code)
      )
        throw error;
      decision = { kind: 'refused', fault: error };
    }
  } else decision = { kind: 'accepted', message };
  // Keep invalid provider state ahead of output/accounting, as before. Validate accepted calls against their snapshot.
  if (providerState) {
    const view = decision.kind === 'accepted' ? decision.message : message;
    view.providerState = validateProviderState(view.providerState, {
      text,
      calls: view.tool_calls,
    });
  }
  return { ...facts, decision };
}
