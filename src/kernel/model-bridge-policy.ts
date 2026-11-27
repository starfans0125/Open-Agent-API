import type { AgentDefinition, Run } from '../core/contracts.js';
import type { ToolPlanMessage } from './model-context.js';
import type { BridgeReplayWork, BridgeToolOffer } from '../core/tool-choice.js';
import { isBridgeReplayProtocol } from '../core/tool-choice.js';
import { Fault, sha } from '../core/util.js';
import { selectModelTools } from '../core/work-manifest.js';
import { buildToolDefs } from '../providers/model-tools.js';
import { clientToolAlias, withClientBindings } from './client-tools.js';
import { responsesControlFault } from '../providers/responses-bridge.js';

export const clientModelBoundary = (run: Run) =>
  run.checkpoint.bridge?.boundary === 'client' ||
  run.metadata['oaa.tool_boundary'] === 'client' ||
  run.metadata['oaa.tools_disabled'] === 'true';

export function modelBridgePolicy(
  run: Run,
  published: string[],
  forced: boolean,
  returned: boolean,
  bound: { agent: AgentDefinition; toolNames: string[] },
) {
  const { bridge, toolChoice, messages } = run.checkpoint;
  if (!bridge?.tools.length) return;
  const caller = new Set(bridge.tools.map((t) => clientToolAlias(t.name)));
  const stamp: BridgeToolOffer = {
    grant: sha(
      JSON.stringify([
        'oaa.bridge-offer/1',
        run.owner,
        run.subject ?? null,
        run.sessionId,
        run.digest,
        run.metadata['oaa.tool_boundary'] ?? bridge.boundary ?? 'hybrid',
        run.metadata['oaa.tools_disabled'] === 'true',
        bridge.tools.map((t) => [t.name, t.description ?? null, t.parameters]),
      ]),
    ),
    mode:
      toolChoice?.mode === 'none' || run.metadata['oaa.tools_disabled'] === 'true'
        ? 'published'
        : forced && toolChoice?.mode === 'required'
          ? 'caller'
          : 'all',
  };
  const prior = messages.filter((m) => m.role === 'assistant' && m.providerState);
  const protocol = prior[0]?.providerState?.protocol;
  const known = prior.some((m) => m.bridgeToolOffer?.grant === stamp.grant);
  const changed = prior.some(
    (m) => m.bridgeToolOffer?.grant !== stamp.grant || m.bridgeToolOffer.mode !== stamp.mode,
  );
  // With no published functions to restore, caller -> all is the same Gemini request catalog.
  // The ordinary native prefix check still applies, including on a v1-only peer.
  const unchangedGeminiReturn =
    protocol === 'gemini-generate' &&
    returned &&
    !published.length &&
    stamp.mode === 'all' &&
    prior.every(
      (m) =>
        !m.bridgeToolOffer ||
        (m.bridgeToolOffer.grant === stamp.grant && m.bridgeToolOffer.mode !== 'published'),
    );
  const replay: BridgeReplayWork | undefined =
    isBridgeReplayProtocol(protocol) &&
    prior.every((m) => m.providerState?.protocol === protocol) &&
    !unchangedGeminiReturn &&
    (changed || (protocol === 'gemini-generate' && stamp.mode === 'caller')) &&
    (known ||
      (protocol === 'gemini-generate' && prior.some((m) => m.bridgeToolOffer)) ||
      (returned && (toolChoice?.mode === 'none' || toolChoice?.mode === 'required')))
      ? {
          ...stamp,
          ...(protocol !== 'anthropic-messages' ? { protocol } : {}),
          publishedNames: published,
          // A pre-stamp gateway could only have accepted a single unchanged catalog throughout its history.
          legacy: known
            ? ['all', 'caller', 'published']
            : toolChoice?.mode === 'required'
              ? ['caller', 'all']
              : ['all', 'caller'],
        }
      : undefined;
  const named = toolChoice?.mode === 'tool' ? clientToolAlias(toolChoice.name) : undefined;
  const disabled = toolChoice?.mode === 'none';
  const clientOnly = clientModelBoundary(run);
  const offeredNames = [...bound.toolNames];
  const noTools = run.metadata['oaa.tools_disabled'] === 'true' || (disabled && !published.length);
  const active =
    replay || disabled || forced || clientOnly
      ? new Set(
          buildToolDefs(selectModelTools(bound.agent, bound.toolNames, clientOnly)).map(
            (t) => t.name,
          ),
        )
      : undefined;
  return {
    stamp,
    replay,
    // Gemini signatures bind declarations. A fresh hybrid offer can declare eligible functions
    // up front while the caller-only ANY allowlist still governs the first plan.
    geminiInitialOffer:
      stamp.mode === 'caller' && !clientOnly && !messages.some((m) => m.role === 'assistant')
        ? { grant: stamp.grant, publishedNames: published }
        : undefined,
    reject(
      message: ToolPlanMessage,
      confirmed: Run,
      publishedAgent: () => AgentDefinition,
    ): Fault | undefined {
      const { tool_calls: calls, bridgeToolOffer: nativeOffer } = message;
      // Plain custom drivers keep their existing first-turn compatibility contract. The extra
      // native selection check belongs to verified native bridge plans, not every model adapter.
      const native = nativeOffer?.grant === stamp.grant && nativeOffer.mode === stamp.mode;
      if (native && message.providerState?.protocol === 'openai-responses') {
        const invalid = responsesControlFault(message.providerState.items, () => {
          // Only a declaration-bearing output needs this lookup. Read the confirmed source, not worker-owned objects.
          if (noTools) return [];
          const all = withClientBindings(publishedAgent(), [], confirmed.checkpoint.bridge);
          return buildToolDefs(selectModelTools(all.agent, offeredNames, clientOnly));
        });
        if (invalid) return invalid;
      }
      if (!active && !disabled && !noTools) return;
      if (
        forced &&
        (native || replay) &&
        (!calls.length || calls.some((c) => (named ? c.name !== named : !caller.has(c.name))))
      )
        return new Fault(
          'tool_choice_unmet',
          'The model did not return the requested caller-tool plan.',
          422,
        );
      if (
        calls.some(
          (c) => noTools || (disabled && caller.has(c.name)) || (active && !active.has(c.name)),
        )
      )
        return new Fault('tool_denied', 'This tool is not enabled for the current turn.', 403);
      return undefined;
    },
  };
}
