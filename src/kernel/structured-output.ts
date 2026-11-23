/**
 * Settling a run that asked for structured output (docs/structured-output.md). Called by execute()
 * when an agent turn sequence has produced its final answer:
 *
 * - the answer is held back while the agent works (RunTextSink.hold), so nothing that might turn out
 *   wrong is ever written to the event log or sent to a stream;
 * - a good answer is normalized (no fence, no prose, compact JSON) and written out in one piece;
 * - a bad one goes back to the agent for a correction round (kernel agents: one more model turn;
 *   external agents: a prompt on the resumed session, only when the engine can resume), up to
 *   `contract.repairs` times, counted in turns and usage;
 * - otherwise the run fails with `structured_output_invalid`, and the message names the problem
 *   without quoting the answer.
 */
import type { AgentDefinition, Run } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { checkAnswer, repairPrompt } from './output-contract.js';
import type { KernelRuntime } from './runtime.js';
import type { RunTextSink } from './text-sink.js';

/** Can the external agent's session be continued with another prompt? Anything else would redo the work. */
export function resumableSession(state: Record<string, unknown> | undefined): boolean {
  if (!state || state.oneShot === true) return false;
  if (state.transport === 'acp') return state.resumable === true;
  if (state.transport === 'a2a') return false;
  return ['sessionId', 'threadId', 'conversationId'].some((key) => typeof state[key] === 'string');
}

async function recordRepair(
  rt: KernelRuntime,
  run: Run,
  next: Run,
  event: string,
  round: number,
  signal: AbortSignal,
) {
  const checkpoints = rt.store.runCheckpoints,
    source = checkpoints.sourceOf(run);
  if (!source) throw checkpoints.detached(run);
  const write = checkpoints.model(
    run,
    next,
    source,
    [{ type: 'tool.progress', data: { source: 'gateway', event, round } }],
    { guard: checkpoints.guard(run, signal), signal },
  );
  const confirmed = typeof write === 'function' ? write : await write;
  if (!confirmed()) throw checkpoints.detached(run);
}

/** A native repair can itself open a caller tool. Its round and resume policy must be durable first. */
export function registerToolChoiceRepair(rt: KernelRuntime, run: Run, signal: AbortSignal) {
  const next = {
    ...run,
    metadata: { ...run.metadata, 'oaa.tool_choice_retries': '1' },
    checkpoint: { ...run.checkpoint },
  };
  if (!resumableSession(next.checkpoint.nativeState)) delete next.checkpoint.nativeState;
  return recordRepair(rt, run, next, 'tool_choice_repair', 1, signal);
}

/** The follow-up for an external agent when the previous answer was rejected; `undefined` for everything else. */
export type Settled = { again: false } | { again: true; nativeInput?: string };

export async function settleStructuredOutput(
  rt: KernelRuntime,
  run: Run,
  agent: AgentDefinition,
  writer: RunTextSink,
  /** The text of the final answer: the last model message, or the external agent's reply. */
  answer: string,
  signal: AbortSignal,
): Promise<Settled> {
  const contract = run.checkpoint.outputContract;
  if (!contract) return { again: false };
  const verdict = checkAnswer(contract, answer, rt.outputSchemas);
  if (verdict.ok) {
    if (run.checkpoint.orchestration) {
      run.checkpoint.orchestration.finalText = verdict.text;
      await rt.store.checkpointOutput(run, await writer.publishFinalOnce(verdict.text));
      writer.close();
      return { again: false };
    }
    const last = run.checkpoint.messages.findLast((m) => m.role === 'assistant');
    if (last) last.content = verdict.text;
    if (!writer.held && run.output.length > 0) {
      return { again: false };
    }
    writer.hold(false);
    writer.emit(verdict.text);
    await writer.flush(true);
    await rt.store.checkpointOutput(run, await writer.finish('completed'));
    writer.close();
    return { again: false };
  }
  const used = contract.used ?? 0;
  if (run.checkpoint.orchestration?.recommendation)
    throw new Fault(
      'structured_output_invalid',
      'The recommendation does not match the requested output schema. No execution or repair was attempted.',
      422,
    );
  const external = agent.engine !== 'kernel';
  const repairable =
    used < contract.repairs && (!external || resumableSession(run.checkpoint.nativeState));
  if (!repairable)
    throw new Fault(
      'structured_output_invalid',
      `The agent's answer is not valid structured output: ${verdict.problem}.` +
        (used > 0 ? ` It was sent back for correction ${used} time${used === 1 ? '' : 's'}.` : '') +
        (external && !resumableSession(run.checkpoint.nativeState) && contract.repairs > 0
          ? ' This agent cannot continue its session, so it was not asked again.'
          : ''),
      422,
    );
  const prompt = repairPrompt(contract, verdict.problem, answer);
  const round = used + 1,
    next = {
      ...run,
      metadata: { ...run.metadata, 'oaa.output_repairs': String(round) },
      checkpoint: { ...run.checkpoint, outputContract: { ...contract, used: round } },
    };
  if (!external) {
    next.checkpoint.messages = [...next.checkpoint.messages, { role: 'user', content: prompt }];
    next.checkpoint.phase = 'model';
  }
  await recordRepair(rt, run, next, 'output_repair', round, signal);
  return external ? { again: true, nativeInput: prompt } : { again: true };
}
