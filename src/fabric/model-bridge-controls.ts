import type { AgentDefinition, Work } from '../core/contracts.js';
import {
  bridgeReplayWorkSchema,
  replayWorkProtocol,
  type BridgeReplayProtocol,
} from '../core/tool-choice.js';
import { Fault } from '../core/util.js';
import type { NativeTurnControls } from '../providers/structured-wire.js';
import { modelToolDefinition } from '../providers/model-tools.js';
const initialOfferSchema = bridgeReplayWorkSchema.pick({ grant: true, publishedNames: true });

/** Rebuild historical description candidates from the validated manifest, never from model output. */
export function modelWorkControls(
  work: Extract<Work, { kind: 'model' }>,
  agent: AgentDefinition,
  publishedCount: number,
  driverProtocol?: BridgeReplayProtocol,
): NativeTurnControls | undefined {
  const base = work.controls
    ? {
        ...(work.controls.outputContract ? { outputContract: work.controls.outputContract } : {}),
        ...(work.controls.toolChoice ? { toolChoice: work.controls.toolChoice } : {}),
      }
    : undefined;
  const initial = driverProtocol === 'gemini-generate' ? work.geminiInitialOffer : undefined;
  if (!work.bridgeReplay && !initial) return base;
  const invalid = () =>
    new Fault(
      'manifest_mismatch',
      'The bridge replay selection does not match this model request.',
      403,
    );
  let hint = work.bridgeReplay;
  if (initial) {
    const checked = initialOfferSchema.safeParse(initial);
    if (
      !checked.success ||
      hint ||
      work.toolBoundary === 'client' ||
      work.controls?.toolChoice?.mode !== 'required' ||
      work.messages.some(
        (m) =>
          m.role === 'assistant' || m.role === 'tool' || m.providerState || m.providerItems?.length,
      )
    )
      throw invalid();
    hint = { ...checked.data, protocol: 'gemini-generate', mode: 'caller', legacy: [] };
  }
  const checked = bridgeReplayWorkSchema.safeParse(hint);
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
    (!initial &&
      !work.messages.some(
        (m) => m.role === 'assistant' && m.providerState?.protocol === protocol,
      )) ||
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
