import type {
  AgentDefinition,
  FilePayload,
  ImageMode,
  NodeAdvertisement,
  NodeCredential,
  ToolBinding,
  Work,
} from '../core/contracts.js';
import { canonical, Fault } from '../core/util.js';
import { replayWorkProtocol, type BridgeReplayProtocol } from '../core/tool-choice.js';

export type PlacementCode =
  | 'node_draining'
  | 'node_revoked'
  | 'agent_scope'
  | 'agent_node_restriction'
  | 'session_node_affinity'
  | 'file_node_restriction'
  | 'provider_unavailable'
  | 'native_disabled'
  | 'native_model_unsupported'
  | 'native_model_unreported'
  | 'agent_policy_unreported'
  | 'project_workspace_unavailable'
  | 'tool_free_reasoning_unsupported'
  | 'capability_scope'
  | 'host_binding'
  | 'capability_unavailable'
  | 'capability_mismatch'
  | 'builtin_unreported'
  | 'script_runtime_disabled'
  | 'result_export_denied'
  | 'tool_selection_unreported'
  | 'byok_unsupported'
  | 'provider_state_unsupported'
  | 'sandbox_unavailable'
  | 'client_tools_unsupported'
  | 'image_input_unsupported';
export type PlacementReason = { code: PlacementCode; message: string };
export type PlacementNode = { credential: NodeCredential; advertisement: NodeAdvertisement };
export type PlacementRequest = {
  owner: string;
  agent: AgentDefinition;
  files: Pick<FilePayload, 'allowedNodes'>[];
  preferred?: string;
  /** The model call carries a caller-supplied key: only BYOK-advertising nodes qualify. */
  byok?: boolean;
  /** Scripts must run inside a verified OS sandbox (a `sandbox`-level caller). */
  sandbox?: boolean;
  providerState?: boolean;
  bridgeReplay?: BridgeReplayProtocol | boolean;
  /** Caller tools are bridged (docs/harness.md): only workers declaring `clientTools` qualify. */
  clientTools?: boolean;
  /** The work carries images (docs/images.md): `url` when any of them is a URL. */
  images?: ImageMode;
};
/** Whether a worker's image-input-v1 declaration covers `demand` for this agent. */
export function imagesSupported(
  advert: NodeAdvertisement,
  agent: AgentDefinition,
  demand: ImageMode,
): boolean {
  const caps = advert.execution?.imageInput;
  if (!caps) return false;
  if (agent.engine !== 'kernel') return demand === 'inline' && !!caps.native[agent.engine];
  const mode = caps.providers[agent.provider];
  return mode === 'url' || (mode === 'inline' && demand === 'inline');
}
export const permits = (patterns: string[], value: string) =>
  patterns.includes('*') || patterns.includes(value);
const reason = (code: PlacementCode, message: string): PlacementReason => ({ code, message });

export function commonPlacement(request: PlacementRequest, node: PlacementNode): PlacementReason[] {
  const reasons: PlacementReason[] = [];
  const id = node.credential.nodeId;
  if (node.credential.owner !== request.owner || !permits(node.credential.agents, request.agent.id))
    reasons.push(reason('agent_scope', 'Node is not granted this agent.'));
  if (request.agent.allowedNodes && !request.agent.allowedNodes.includes(id))
    reasons.push(reason('agent_node_restriction', 'Agent is restricted to other nodes.'));
  if (request.preferred && request.preferred !== id)
    reasons.push(
      reason('session_node_affinity', 'The native session belongs to a different node.'),
    );
  if (request.files.some((f) => f.allowedNodes && !f.allowedNodes.includes(id)))
    reasons.push(
      reason(
        'file_node_restriction',
        'At least one input or artifact cannot be transferred to this node.',
      ),
    );
  return reasons;
}
export function permitsA2ATaskLookup(
  owner: string,
  agent: AgentDefinition,
  adapter: string,
  node: PlacementNode,
): boolean {
  const { advertisement, credential } = node;
  return (
    advertisement.execution?.a2aTaskRecoveryVersion === 1 &&
    agent.engine === `adapter/${adapter}` &&
    !commonPlacement({ owner, agent, files: [] }, node).length &&
    permits(credential.capabilities, `native/${agent.engine}`) &&
    advertisement.natives.includes(agent.engine)
  );
}
export function modelPlacement(
  request: PlacementRequest,
  node: PlacementNode,
  toolNames?: string[],
): PlacementReason[] {
  const reasons = commonPlacement(request, node);
  const a = request.agent;
  const advert = node.advertisement;
  if (
    a.engine === 'antigravity' &&
    a.access &&
    a.access.approval !== 'native' &&
    !advert.execution?.clientTools?.native.includes('antigravity')
  )
    reasons.push(
      reason(
        'client_tools_unsupported',
        'This Antigravity approval policy requires verified ACP support.',
      ),
    );
  if (
    a.access?.workspace === 'project' &&
    (!advert.execution?.projectWorkspaces?.includes(a.id) ||
      !advert.execution?.projectEngines?.includes(a.engine))
  )
    reasons.push(
      reason(
        'project_workspace_unavailable',
        'This node has no publisher-bound local project for this agent.',
      ),
    );
  if (
    (a.access ||
      a.orchestration ||
      a.modelPolicy ||
      a.routes.some((r) => r.qualityTier !== undefined)) &&
    advert.execution?.agentPolicyVersion !== 1
  )
    reasons.push(
      reason(
        'agent_policy_unreported',
        'This worker has not negotiated agent-policy-v1 for the publication.',
      ),
    );
  if (request.images && !imagesSupported(advert, a, request.images))
    reasons.push(
      reason(
        'image_input_unsupported',
        request.images === 'url'
          ? 'Worker cannot hand image URLs to this provider or engine (image-input-v1).'
          : 'Worker has not declared image input (image-input-v1) for this provider or engine.',
      ),
    );
  if (request.clientTools && !advert.execution?.clientTools?.native.includes(a.engine))
    reasons.push(
      reason(
        'client_tools_unsupported',
        'Worker has not declared caller-tool bridging (client-tools-v1) for this engine.',
      ),
    );
  if (a.engine === 'kernel') {
    if (request.bridgeReplay) {
      const protocol = request.bridgeReplay === true ? 'anthropic-messages' : request.bridgeReplay;
      const claims = advert.execution?.bridgeReplayProtocols;
      const supported =
        claims && Object.hasOwn(claims, a.provider)
          ? claims[a.provider] === protocol
          : protocol === 'anthropic-messages' &&
            advert.execution?.bridgeReplayProviders?.includes(a.provider);
      if (!supported)
        reasons.push(
          reason(
            'provider_state_unsupported',
            'Worker does not declare native bridge replay for this provider and protocol.',
          ),
        );
    }
    if (request.providerState && !advert.execution?.providerStateProviders?.includes(a.provider))
      reasons.push(
        reason(
          'provider_state_unsupported',
          "Worker cannot preserve this provider's native turn state.",
        ),
      );
    if (request.byok) {
      // Never fall back to the node's own key: the provider must explicitly accept caller keys.
      if (!advert.execution?.byokProviders?.includes(a.provider))
        reasons.push(
          reason('byok_unsupported', 'Provider does not accept caller-supplied keys on this node.'),
        );
    } else if (!advert.providers.includes(a.provider))
      reasons.push(reason('provider_unavailable', 'Model provider is not available on this node.'));
    if (toolNames && toolNames.length !== a.tools.length && !advert.execution?.toolSelection)
      reasons.push(
        reason(
          'tool_selection_unreported',
          'Worker cannot confirm support for a restricted per-turn tool list.',
        ),
      );
  } else {
    if (!permits(node.credential.capabilities, `native/${a.engine}`))
      reasons.push(
        reason('capability_scope', 'Node credential does not grant this native executor.'),
      );
    if (!advert.natives.includes(a.engine))
      reasons.push(
        reason('native_disabled', 'Native adapter is not enabled or installed on this node.'),
      );
    if (request.sandbox && !advert.execution?.sandbox?.kinds.includes(`native/${a.engine}`))
      reasons.push(
        reason(
          'sandbox_unavailable',
          'This node has no verified OS sandbox for this native agent.',
        ),
      );
    if (advert.natives.includes(a.engine)) {
      if (
        a.modelPolicy?.mode === 'discover' &&
        a.model !== 'default' &&
        !a.routes.some((r) => r.model === a.model && !r.discovered) &&
        !advert.execution?.modelCatalogs?.[a.engine]?.models.some((m) => m.id === a.model)
      )
        reasons.push(
          reason('native_model_unreported', 'This worker has not discovered the selected model.'),
        );
      const models = advert.execution?.nativeModels[a.engine];
      if (models?.mode === 'allowlist' && !models.models.includes(a.model))
        reasons.push(
          reason(
            'native_model_unsupported',
            'This node has no configured mapping for the selected native model.',
          ),
        );
      else if (!models && a.model !== 'default')
        reasons.push(
          reason(
            'native_model_unreported',
            'Legacy worker has not reported support for selecting a non-default native model.',
          ),
        );
    }
  }
  return reasons;
}
export function toolPlacement(
  request: PlacementRequest,
  node: PlacementNode,
  binding: ToolBinding,
): PlacementReason[] {
  if (
    binding.handler.kind === 'builtin' &&
    (binding.handler.name === 'memory_read' ||
      binding.handler.name === 'memory_write' ||
      binding.handler.name === 'memory_search')
  ) {
    return commonPlacement({ ...request, files: [], preferred: undefined }, node);
  }
  const reasons = commonPlacement({ ...request, preferred: undefined }, node);
  const cap = binding.capability;
  const advert = node.advertisement;
  if (!permits(node.credential.capabilities, cap.id))
    reasons.push(reason('capability_scope', 'Node credential does not grant this capability.'));
  if (cap.nodeId && cap.nodeId !== node.credential.nodeId)
    reasons.push(reason('host_binding', 'Capability belongs to a different host.'));
  if (!cap.resultExport)
    reasons.push(
      reason('result_export_denied', 'Capability does not permit results to leave its executor.'),
    );
  if (binding.handler.kind === 'builtin') {
    if (
      binding.handler.name !== 'memory_read' &&
      binding.handler.name !== 'memory_write' &&
      binding.handler.name !== 'memory_search' &&
      !advert.execution?.builtins.includes(binding.handler.name)
    )
      reasons.push(reason('builtin_unreported', 'Worker has not reported this built-in tool.'));
  } else if (binding.handler.kind === 'script') {
    if (!advert.execution?.scripts.includes(binding.handler.runtime))
      reasons.push(
        reason('script_runtime_disabled', 'The required portable script runtime is not enabled.'),
      );
    if (request.sandbox && !advert.execution?.sandbox?.kinds.includes('script'))
      reasons.push(
        reason('sandbox_unavailable', 'This node has no verified OS sandbox for scripts.'),
      );
  } else {
    const versions = advert.capabilities.filter((c) => c.id === cap.id);
    if (!versions.length)
      reasons.push(
        reason('capability_unavailable', 'The named host capability is not advertised.'),
      );
    else if (!versions.some((found) => canonical(found) === canonical(cap)))
      reasons.push(
        reason(
          'capability_mismatch',
          'Advertised capability metadata or version differs from the published binding.',
        ),
      );
  }
  return reasons;
}
export function workPlacement(
  work: Work,
  agent: AgentDefinition,
  node: PlacementNode,
  preferred?: string,
): PlacementReason[] {
  const request: PlacementRequest = {
    owner: work.context.owner,
    agent: work.kind === 'tool' ? agent : work.agent,
    files: work.context.files,
    preferred,
    byok: work.kind === 'model' && !!work.credential,
    providerState:
      work.kind === 'model' && work.messages.some((message) => !!message.providerState),
    bridgeReplay:
      work.kind === 'model' && work.bridgeReplay
        ? replayWorkProtocol(work.bridgeReplay)
        : undefined,
    sandbox: (work.kind === 'tool' || work.kind === 'native') && work.isolation === 'sandbox',
    // Kernel bridging appends synthetic caller bindings after the published tools.
    clientTools:
      (work.kind === 'native' && !!work.clientTools?.length) ||
      (work.kind === 'model' && work.agent.tools.length > agent.tools.length),
    images: workImageDemand(work),
  };
  if (
    work.kind === 'native' &&
    work.toolsDisabled &&
    !node.advertisement.execution?.toolFreeReasoning?.includes(work.agent.engine)
  )
    return [
      reason(
        'tool_free_reasoning_unsupported',
        'This worker does not support planning mode for this engine.',
      ),
    ];
  return work.kind === 'tool'
    ? toolPlacement(request, node, work.binding)
    : modelPlacement(request, node, work.kind === 'model' ? work.toolNames : undefined);
}
export function unplacedFault(draining: boolean, legacyBridge: boolean) {
  if (draining)
    return new Fault(
      'node_draining',
      'An otherwise eligible node is draining. Restore capacity before explicitly resuming this checkpoint.',
      503,
    );
  if (legacyBridge)
    return new Fault(
      'provider_state_unsupported',
      'Upgrade an eligible worker for native caller-tool replay, then resume the original run.',
      503,
    );
  return new Fault(
    'capability_unavailable',
    'No authorized online node satisfies the model, capability, and data-placement requirements.',
    503,
  );
}
function workImageDemand(work: Work): ImageMode | undefined {
  if (work.kind === 'native') return work.context.images?.length ? 'inline' : undefined;
  if (work.kind !== 'model') return undefined;
  const images = work.messages.flatMap((m) => m.images ?? []);
  if (!images.length) return undefined;
  return images.some((i) => i.kind === 'url') ? 'url' : 'inline';
}
export function workTarget(work: Work): string {
  if (work.kind === 'tool')
    return `tool:${work.binding.capability.id}@${work.binding.capability.version}`;
  return `${work.kind}:${work.agent.engine}:${work.agent.provider}:${work.agent.model}`;
}
