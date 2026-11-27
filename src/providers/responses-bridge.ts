import type { AgentDefinition, ToolCall } from '../core/contracts.js';
import type { BridgeToolOffer } from '../core/tool-choice.js';
import { chargeJson, JsonByteBudget } from '../core/bounded-json.js';
import { LIMITS } from '../core/limits.js';
import { Fault } from '../core/util.js';
import { VerifiedBridgeOffers, offerMismatch, type BridgeReplay } from './bridge-offers.js';
import { buildToolDefs, parseToolArguments, type ModelToolDefinition } from './model-tools.js';

type Item = Record<string, unknown>;
export type ResponsesTool = ModelToolDefinition & { type: 'function'; strict: false };
export const responsesTool = (t: ModelToolDefinition): ResponsesTool => ({
  type: 'function',
  ...t,
  strict: false,
});
const record = (v: unknown): v is Item => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: ResponsesTool, b: ResponsesTool) =>
  a.name === b.name &&
  a.description === b.description &&
  (a.parameters === b.parameters || JSON.stringify(a.parameters) === JSON.stringify(b.parameters));
const invalid = () =>
  new Fault(
    'invalid_provider_state',
    'Stored Responses function calls do not match the normalized turn.',
    502,
  );

export function checkResponsesToolProjection(items: Item[], calls: ToolCall[]): void {
  const native = items.filter((i) => i.type === 'function_call');
  if (native.length !== calls.length) throw invalid();
  for (const [n, call] of calls.entries()) {
    const item = native[n]!;
    if (
      !call ||
      typeof item.call_id !== 'string' ||
      !item.call_id ||
      item.call_id !== call.id ||
      typeof item.name !== 'string' ||
      !item.name ||
      item.name !== call.name ||
      (item.status != null && item.status !== 'completed') ||
      item.namespace != null ||
      (item.caller != null && (!record(item.caller) || item.caller.type !== 'direct')) ||
      (item.arguments != null && typeof item.arguments !== 'string')
    )
      throw invalid();
    let args;
    try {
      args = parseToolArguments(call.name, (item.arguments ?? '') as string);
    } catch {
      throw invalid();
    }
    if (JSON.stringify(args) !== JSON.stringify(call.arguments)) throw invalid();
  }
}

/** A native output can echo an existing function, never install one or supply operator instructions. */
export function responsesControlFault(
  items: Item[],
  allowed: () => ModelToolDefinition[],
): Fault | undefined {
  let known: Map<string, ModelToolDefinition> | undefined;
  const refused = () =>
    new Fault(
      'invalid_provider_state',
      'A Responses output contains an unverified control item.',
      502,
    );
  for (const item of items) {
    if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
      // Other roles on additional_tools already have no legal input representation and are skipped by the codec.
      if (item.type === 'additional_tools' && item.role !== 'developer') continue;
      const fields =
        item.type === 'additional_tools'
          ? ['type', 'role', 'tools', 'id', 'created_by']
          : ['type', 'tools', 'id', 'call_id', 'execution', 'status', 'created_by'];
      if (!Array.isArray(item.tools) || !Object.keys(item).every((k) => fields.includes(k)))
        return refused();
      known ??= new Map(allowed().map((t) => [t.name, t]));
      for (const value of item.tools) {
        if (
          !record(value) ||
          value.type !== 'function' ||
          typeof value.name !== 'string' ||
          value.strict !== false ||
          !Object.keys(value).every((k) =>
            ['type', 'name', 'description', 'parameters', 'strict'].includes(k),
          )
        )
          return refused();
        const t = known.get(value.name);
        if (
          !t ||
          value.description !== t.description ||
          JSON.stringify(value.parameters) !== JSON.stringify(t.parameters)
        )
          return refused();
      }
    } else if (
      (item.role != null && item.role !== 'assistant') ||
      item.type === 'configuration_update' ||
      item.type === 'function_call_output'
    )
      return refused();
  }
  return undefined;
}

/** Keep the original top-level catalog and append verified new declarations at the tool return that made them available. */
export class ResponsesBridgeHistory {
  private readonly offers: VerifiedBridgeOffers<ResponsesTool>;
  private readonly callers: Set<string>;
  private readonly declared = new Map<string, ResponsesTool>();
  private readonly extraBytes = new JsonByteBudget(
    LIMITS.contextBytes,
    () =>
      new Fault(
        'context_limit',
        'Responses tool additions exceed the replay context byte budget.',
        409,
      ),
  );
  private base?: ResponsesTool[];
  private active?: ResponsesTool[];

  constructor(agent: AgentDefinition, r: BridgeReplay, live: ResponsesTool[]) {
    this.callers = new Set(r.caller.map((t) => t.name));
    this.offers = new VerifiedBridgeOffers(
      r,
      live,
      (defs) => buildToolDefs(agent, defs).map(responsesTool),
      same,
    );
  }
  get tools() {
    return this.base ?? this.offers.current;
  }
  before(offer: BridgeToolOffer | undefined, checked: string, input: Item[]) {
    this.select(
      this.offers.historical(offer, checked, (tools) => ({ input, tools })),
      input,
    );
  }
  observed(items: Item[], calls: ToolCall[]) {
    checkResponsesToolProjection(items, calls);
    const fault = responsesControlFault(items, () => this.active ?? []);
    if (fault) throw fault;
  }
  legacyItems(items: unknown[], calls: ToolCall[]) {
    // A later v1 prefix can bind old ordinary data, but no unbound record can add a new catalog.
    if (this.base || !items.every(record)) throw offerMismatch();
    checkResponsesToolProjection(items, calls);
    const fault = responsesControlFault(items, () => []);
    if (fault) throw fault;
  }
  current(input: Item[], wire: Item) {
    const live = this.offers.current;
    this.select(live, input);
    if (!live.length) {
      if (this.declared.size) wire.tool_choice = 'none';
      return;
    }
    if (live.length === this.declared.size) return;
    const choice = wire.tool_choice;
    if (record(choice) && choice.type === 'function') {
      if (!live.some((t) => t.name === choice.name)) throw offerMismatch();
      return;
    }
    if (choice === 'none') return;
    wire.tool_choice = {
      type: 'allowed_tools',
      mode: choice === 'required' ? 'required' : 'auto',
      tools: live.map((t) => ({ type: 'function', name: t.name })),
    };
  }
  private select(next: ResponsesTool[], input: Item[]) {
    if (!this.base) {
      this.base = this.active = next;
      for (const t of next) this.declared.set(t.name, t);
      return;
    }
    if (this.active === next) return;
    const additions: ResponsesTool[] = [];
    for (const t of next) {
      const prev = this.declared.get(t.name);
      if (prev) {
        if (!same(prev, t)) throw offerMismatch();
        continue;
      }
      if (this.callers.has(t.name)) throw offerMismatch();
      additions.push(t);
    }
    if (additions.length) {
      const last = input.at(-1);
      if (last?.type !== 'function_call_output' && last?.role !== 'user') throw offerMismatch();
      const update = { type: 'additional_tools', role: 'developer', tools: additions };
      this.extraBytes.charge(1);
      chargeJson(update, this.extraBytes);
      input.push(update);
      for (const t of additions) this.declared.set(t.name, t);
    }
    this.active = next;
  }
}
