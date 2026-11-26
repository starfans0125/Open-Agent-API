import {
  providerStateSchema,
  type AgentDefinition,
  type ModelMessage,
  type ProviderTurnState,
  type ToolCall,
} from '../core/contracts.js';
import type { ProviderConfig } from '../config/config.js';
import { snapshotJsonBounded } from '../core/bounded-json.js';
import { Fault, sha } from '../core/util.js';

type Projection = { text: string; calls: ToolCall[] };
const MAX_STATE_BYTES = 2_000_000;
const sizeExceeded = new Error('Provider state byte budget exceeded.');
const digest = (value: unknown) => sha(JSON.stringify(value));
const target = (config: ProviderConfig, agent: AgentDefinition) =>
  digest({
    protocol: config.kind,
    endpoint: config.baseUrl.replace(/\/+$/, ''),
    model: agent.model,
    ...(config.kind === 'anthropic-messages'
      ? { version: config.anthropicVersion ?? '2023-06-01' }
      : {}),
  });

function hasStrictEnvelope(value: unknown): boolean {
  if (!value || typeof value !== 'object' || 'toJSON' in value) return false;
  // JSON drops undefined fields. Keep rejecting unknown envelope fields without reading their values again.
  for (const key in value) if (!Object.hasOwn(providerStateSchema.shape, key)) return false;
  return true;
}

/** Local consistency checks, not an attestation of a worker or a provider signature. */
export function validateProviderState(value: unknown, projection: Projection): ProviderTurnState {
  let snapshot: unknown;
  let strict: boolean;
  try {
    snapshot = snapshotJsonBounded(value, MAX_STATE_BYTES, () => sizeExceeded);
    strict = hasStrictEnvelope(value);
  } catch (error) {
    if (error === sizeExceeded)
      throw new Fault(
        'provider_state_too_large',
        'Provider turn state exceeds 2,000,000 UTF-8 JSON bytes.',
        413,
      );
    throw new Fault('invalid_provider_state', 'Provider turn state is not JSON.', 502);
  }
  if (snapshot === undefined)
    throw new Fault('invalid_provider_state', 'Provider turn state is missing.', 502);
  const parsed = providerStateSchema.safeParse(snapshot);
  if (!parsed.success || !strict || parsed.data.projection !== digest(projection))
    throw new Fault(
      'invalid_provider_state',
      'Provider turn state does not match its normalized result.',
      502,
    );
  return parsed.data;
}

export function captureProviderState(
  config: ProviderConfig,
  agent: AgentDefinition,
  prefix: unknown,
  items: unknown[],
  projection: Projection,
): ProviderTurnState {
  return validateProviderState(
    {
      format: 'oaa.provider-turn.v1',
      protocol: config.kind,
      target: target(config, agent),
      prefix: digest(prefix),
      projection: digest(projection),
      items,
    },
    projection,
  );
}

export function replayProviderState(
  config: ProviderConfig,
  agent: AgentDefinition,
  prefix: unknown,
  message: ModelMessage,
): Record<string, unknown>[] | undefined {
  if (!message.providerState) return undefined;
  const state = validateProviderState(message.providerState, {
    text: message.content,
    calls: message.tool_calls ?? [],
  });
  if (
    message.role !== 'assistant' ||
    state.protocol !== config.kind ||
    state.target !== target(config, agent) ||
    state.prefix !== digest(prefix)
  )
    throw new Fault(
      'provider_state_mismatch',
      'Provider, model, tools, or conversation prefix changed. Restore the original configuration or start a new session.',
      409,
    );
  return state.items;
}

export function checkProviderStateProtocol(config: ProviderConfig, messages: ModelMessage[]): void {
  if (
    messages.some(
      (message) =>
        (message.providerState &&
          (message.role !== 'assistant' || message.providerState.protocol !== config.kind)) ||
        (message.providerItems?.length && config.kind !== 'openai-responses'),
    )
  )
    throw new Fault(
      'provider_state_mismatch',
      'Stored provider content cannot be translated to a different protocol.',
      409,
    );
}
