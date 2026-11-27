/**
 * Execution metadata a worker may send. Newer fields that an older gateway's strict schema would
 * reject are included only after the gateway offered the matching feature in `welcome.features`.
 */
import type { NodeAdvertisement } from '../core/contracts.js';

export type Negotiated = {
  byok: boolean;
  sandbox: boolean;
  providerState?: boolean;
  bridgeReplay?: boolean;
  qualifiedReplay?: boolean;
  clientTools?: boolean;
  imageInput?: boolean;
  modelCatalogs?: boolean;
  agentPolicy?: boolean;
  toolFreeReasoning?: boolean;
  traceContext?: boolean;
  adapterProfiles?: boolean;
  a2aTaskRecovery?: boolean;
};
export const NO_NEGOTIATION: Negotiated = {
  byok: false,
  sandbox: false,
  providerState: false,
  bridgeReplay: false,
  qualifiedReplay: false,
  clientTools: false,
  imageInput: false,
  modelCatalogs: false,
  agentPolicy: false,
  toolFreeReasoning: false,
  traceContext: false,
  adapterProfiles: false,
  a2aTaskRecovery: false,
};

export function advertisedExecution(
  execution: NodeAdvertisement['execution'],
  negotiated: Negotiated,
): NodeAdvertisement['execution'] {
  if (!execution) return execution;
  const {
    byokProviders,
    sandbox,
    providerStateProviders,
    bridgeReplayProviders,
    bridgeReplayProtocols,
    clientTools,
    imageInput,
    modelCatalogs,
    agentPolicyVersion,
    projectWorkspaces,
    projectEngines,
    toolFreeReasoning,
    traceContextVersion,
    adapterProfiles,
    a2aTaskRecoveryVersion,
    ...legacy
  } = execution;
  return {
    ...legacy,
    ...(negotiated.clientTools && clientTools ? { clientTools } : {}),
    ...(negotiated.byok && byokProviders ? { byokProviders } : {}),
    ...(negotiated.sandbox && sandbox ? { sandbox } : {}),
    ...(negotiated.providerState && providerStateProviders ? { providerStateProviders } : {}),
    ...(negotiated.providerState && negotiated.bridgeReplay && bridgeReplayProviders?.length
      ? { bridgeReplayProviders }
      : {}),
    ...(negotiated.providerState &&
    negotiated.bridgeReplay &&
    negotiated.qualifiedReplay &&
    bridgeReplayProtocols &&
    Object.keys(bridgeReplayProtocols).length
      ? { bridgeReplayProtocols }
      : {}),
    ...(negotiated.imageInput && imageInput ? { imageInput } : {}),
    ...(negotiated.modelCatalogs && modelCatalogs ? { modelCatalogs } : {}),
    ...(negotiated.agentPolicy && agentPolicyVersion ? { agentPolicyVersion } : {}),
    ...(negotiated.agentPolicy && projectWorkspaces ? { projectWorkspaces } : {}),
    ...(negotiated.agentPolicy && projectEngines ? { projectEngines } : {}),
    ...(negotiated.toolFreeReasoning && toolFreeReasoning ? { toolFreeReasoning } : {}),
    ...(negotiated.traceContext && traceContextVersion ? { traceContextVersion } : {}),
    ...(negotiated.a2aTaskRecovery && a2aTaskRecoveryVersion ? { a2aTaskRecoveryVersion } : {}),
    ...(negotiated.adapterProfiles && adapterProfiles && Object.keys(adapterProfiles).length
      ? { adapterProfiles }
      : {}),
  };
}
