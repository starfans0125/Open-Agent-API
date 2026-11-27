import type { AgentDefinition, Work } from '../core/contracts.js';
import { bridgeReplayWorkSchema, replayWorkProtocol } from '../core/tool-choice.js';
import { Fault } from '../core/util.js';
import type { NativeTurnControls } from '../providers/structured-wire.js';
import { modelToolDefinition } from '../providers/model-tools.js';

/** Rebuild historical description candidates from the validated manifest, never from model output. */
export function modelWorkControls(
  work: Extract<Work, { kind: 'model' }>,
  agent: AgentDefinition,
  publishedCount: number,
): NativeTurnControls | undefined {
  const base = work.controls
    ? {
        ...(work.controls.outputContract ? { outputContract: work.controls.outputContract } : {}),
        ...(work.controls.toolChoice ? { toolChoice: work.controls.toolChoice } : {}),
      }
    : undefined;
  if (!work.bridgeReplay) return base;
  const invalid = () =>
    new Fault(
      'manifest_mismatch',
      'The bridge replay selection does not match this model request.',
      403,
    );
  const checked = bridgeReplayWorkSchema.safeParse(work.bridgeReplay);
  if (!checked.success) throw invalid();
  const { grant, mode, legacy, publishedNames } = checked.data;
  const protocol = replayWorkProtocol(checked.data);
  const names = new Set(publishedNames);
  const published = agent.tools.slice(0, publishedCount).filter((t) => names.has(t.name));
  const caller = agent.tools.slice(publishedCount);
  const active =
    mode === 'all' ? [...published, ...caller] : mode === 'caller' ? caller : published;
  const offered = new Set(work.toolNames);
  if (
    !caller.length ||
    new Set(agent.tools.map((t) => t.name)).size !== agent.tools.length ||
    !caller.every(
      (t) =>
        t.handler.kind === 'node' &&
        t.handler.reference === 'client/' + t.name &&
        t.capability.id === 'client/' + t.name,
    ) ||
    published.length !== publishedNames.length ||
    (work.toolBoundary === 'client' && published.length) ||
    !work.toolNames ||
    offered.size !== work.toolNames.length ||
    offered.size !== active.length ||
    !active.every((t) => offered.has(t.name)) ||
    !work.messages.some((m) => m.role === 'assistant' && m.providerState?.protocol === protocol) ||
    work.messages.some((m) => m.providerState && m.providerState.protocol !== protocol)
  )
    throw invalid();
  return {
    ...base,
    bridgeReplay: {
      grant,
      mode,
      legacy,
      caller: caller.map(modelToolDefinition),
      published: published.map(modelToolDefinition),
    },
  };
}
