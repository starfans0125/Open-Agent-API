import {
  providerStateSchema,
  type AgentDefinition,
  type ModelMessage,
  type ProviderTurnState,
  type ToolCall,
} from '../core/contracts.js';
import type { ProviderConfig } from '../config/config.js';
import { chargeJson, JsonByteBudget, snapshotJsonBounded } from '../core/bounded-json.js';
import { PROVIDER_STATE_LIMITS } from '../core/limits.js';
import { Fault, sha } from '../core/util.js';

type Projection = { text: string; calls: ToolCall[] };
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

function encodingFault(error: unknown): Fault {
  return error === sizeExceeded
    ? new Fault(
        'provider_state_too_large',
        'Provider turn state exceeds 2,000,000 UTF-8 JSON bytes.',
        413,
      )
    : new Fault('invalid_provider_state', 'Provider turn state is not JSON.', 502);
}

const invalidState = () =>
  new Fault(
    'invalid_provider_state',
    'Provider turn state does not match its normalized result.',
    502,
  );

function envelope(
  protocol: ProviderConfig['kind'],
  target: string,
  prefix: string,
  projection: string,
  items: unknown[],
) {
  return { format: 'oaa.provider-turn.v1', protocol, target, prefix, projection, items };
}

const MIN_RESERVATION_UNITS = 16_384;

// For flat string/boolean/null JSON read from UTF-8, native quoting cannot take more bytes
// than the containing frame. Numbers can expand after parsing (1e20); use exact accounting for them.
function longStringUnits(part: Record<string, unknown>): number {
  let units = 0;
  if ('toJSON' in part) return 0;
  for (const key in part) {
    if (!Object.hasOwn(part, key)) continue;
    const value = part[key];
    if (typeof value === 'string') units += value.length;
    else if (value !== null && typeof value !== 'boolean') return 0;
  }
  return units >= MIN_RESERVATION_UNITS ? units : 0;
}

/** Keep only replayable items owned by the JSON stream parser. The provider's finish reason decides whether they are needed. */
export class StreamedProviderItems {
  private readonly bytes = new JsonByteBudget(PROVIDER_STATE_LIMITS.bytes, () => sizeExceeded);
  private kept: Record<string, unknown>[] | undefined = [];
  private count = 0;
  private failure?: Fault;
  private deferred?: { parts: Record<string, unknown>[]; min: number; max: number };

  constructor(protocol: ProviderTurnState['protocol']) {
    // All three hashes have a fixed wire width, even though the projection is not known yet.
    const hash = '0'.repeat(64);
    this.bytes.charge(Buffer.byteLength(JSON.stringify(envelope(protocol, hash, hash, hash, []))));
  }

  /** frameBytes, if supplied, is the decoder's checked UTF-8 length for the frame that contained this part. */
  appendOwned(part: Record<string, unknown>, frameBytes = 0): boolean {
    if (this.failure) return false;
    try {
      if (this.count++ > 0) this.bytes.charge(1);
      const min =
        frameBytes >= MIN_RESERVATION_UNITS && this.count <= PROVIDER_STATE_LIMITS.items
          ? longStringUnits(part)
          : 0;
      if (min) {
        const d = (this.deferred ??= { parts: [], min: 0, max: 0 });
        d.min += min;
        d.max += frameBytes;
        d.parts.push(part);
      } else chargeJson(part, this.bytes);
      const pending = this.deferred;
      if (pending) {
        this.bytes.check(pending.min);
        // A large or padded frame is not proof of overflow. Resolve only the outstanding
        // reservations if their upper bound no longer fits, or before releasing them on count overflow.
        if (pending.max > this.bytes.remainingBytes || this.count > PROVIDER_STATE_LIMITS.items) {
          for (const saved of pending.parts) chargeJson(saved, this.bytes);
          this.deferred = undefined;
        }
      }
    } catch (error) {
      this.kept = undefined;
      this.deferred = undefined;
      this.failure = encodingFault(error);
      return false;
    }
    // Size is checked before shape at final validation. Keep counting after an item-count refusal, but keep no objects.
    if (this.count > PROVIDER_STATE_LIMITS.items) this.kept = undefined;
    this.kept?.push(part);
    return this.kept !== undefined;
  }

  finish(): Record<string, unknown>[] {
    if (this.failure) throw this.failure;
    if (!this.kept) throw invalidState();
    return this.kept;
  }
}

/** Local consistency checks, not an attestation of a worker or a provider signature. */
export function validateProviderState(value: unknown, projection: Projection): ProviderTurnState {
  let snapshot: unknown;
  let strict: boolean;
  try {
    snapshot = snapshotJsonBounded(value, PROVIDER_STATE_LIMITS.bytes, () => sizeExceeded);
    strict = hasStrictEnvelope(value);
  } catch (error) {
    throw encodingFault(error);
  }
  if (snapshot === undefined)
    throw new Fault('invalid_provider_state', 'Provider turn state is missing.', 502);
  const parsed = providerStateSchema.safeParse(snapshot);
  if (!parsed.success || !strict || parsed.data.projection !== digest(projection))
    throw invalidState();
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
    envelope(config.kind, target(config, agent), digest(prefix), digest(projection), items),
    projection,
  );
}

export function replayProviderState(
  config: ProviderConfig,
  agent: AgentDefinition,
  prefix: unknown,
  message: ModelMessage,
): Record<string, unknown>[] | undefined {
  return replayBoundState(config, agent, message, () => prefix);
}

/** Build the historical request only after the native result, protocol and target have been checked. */
export function replayBoundState(
  config: ProviderConfig,
  agent: AgentDefinition,
  message: ModelMessage,
  prefixFor: (checkedDigest: string) => unknown,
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
    state.prefix !== digest(prefixFor(state.prefix))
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
