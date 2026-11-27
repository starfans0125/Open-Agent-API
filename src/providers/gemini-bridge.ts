import type { AgentDefinition, ToolCall } from '../core/contracts.js';
import type { BridgeToolOffer, ToolChoicePolicy } from '../core/tool-choice.js';
import { chargeJson, JsonByteBudget } from '../core/bounded-json.js';
import { LIMITS } from '../core/limits.js';
import { Fault, sha } from '../core/util.js';
import { VerifiedBridgeOffers, offerMismatch, type BridgeReplay } from './bridge-offers.js';
import { buildToolDefs, sameModelTool, type ModelToolDefinition } from './model-tools.js';

type Part = Record<string, unknown>;
type Catalog = ModelToolDefinition[];
type CallNames = Map<string, { name: string; id?: string }>;
const record = (v: unknown): v is Part => !!v && typeof v === 'object' && !Array.isArray(v);
export const geminiTools = (defs: Catalog) => (defs.length ? [{ functionDeclarations: defs }] : []);
const invalid = () =>
  new Fault('invalid_provider_state', 'Stored Gemini calls do not match the normalized turn.', 502);
const catalogLimit = () =>
  new Fault(
    'context_limit',
    'Gemini bridge declarations exceed the replay context byte budget.',
    409,
  );

/** Match in model order. An OAA-generated ID for an anonymous call must never become a native ID. */
export function checkGeminiToolProjection(
  parts: Part[],
  calls: ToolCall[],
  bridge: boolean,
  names?: CallNames,
): void {
  let i = 0;
  for (const part of parts) {
    if (bridge && part.functionResponse !== undefined) throw invalid();
    if (part.functionCall === undefined) continue;
    const fn = part.functionCall,
      call = calls[i++];
    if (
      !record(fn) ||
      !call ||
      fn.name !== call.name ||
      (fn.id !== undefined && fn.id !== call.id) ||
      (bridge &&
        ((fn.args !== undefined && !record(fn.args)) ||
          (fn.willContinue != null && fn.willContinue !== false) ||
          (fn.partialArgs != null &&
            (!Array.isArray(fn.partialArgs) || fn.partialArgs.length !== 0)) ||
          (fn.id === undefined && call.id !== `call_${i}_${call.name}`))) ||
      JSON.stringify(fn.args ?? {}) !== JSON.stringify(call.arguments)
    )
      throw invalid();
    names?.set(call.id, { name: call.name, ...(typeof fn.id === 'string' ? { id: fn.id } : {}) });
  }
  if (i !== calls.length) throw invalid();
}

// Only known unsigned output can be sent back under different top-level declarations.
function plain(part: Part) {
  if (Object.keys(part).length !== 1) return false;
  if (typeof part.text === 'string') return true;
  return (
    record(part.functionCall) &&
    Object.keys(part.functionCall).every((k) => ['id', 'name', 'args'].includes(k))
  );
}

export class GeminiBridgeHistory {
  private readonly offers: VerifiedBridgeOffers<ModelToolDefinition>;
  private declared?: Catalog;
  private active?: Catalog;
  private readonly measured = new Map<Catalog, boolean>();
  private guarded = false;
  constructor(
    agent: AgentDefinition,
    private readonly replay: BridgeReplay,
    live: Catalog,
  ) {
    this.offers = new VerifiedBridgeOffers(
      replay,
      live,
      (defs) => buildToolDefs(agent, defs),
      sameModelTool,
    );
  }
  get tools() {
    return geminiTools(this.declared ?? this.offers.current);
  }
  before(
    offer: BridgeToolOffer | undefined,
    checked: string,
    prefix: (tools: ReturnType<typeof geminiTools>) => unknown,
  ) {
    const original = (defs: Catalog) => prefix(geminiTools(defs));
    const active = this.offers.historical(offer, checked, original);
    // A capable worker can start a forced hybrid turn with a stable full catalog. A legacy
    // worker declares only caller functions. Only the actual persisted prefix selects between them.
    if (
      !this.declared &&
      offer?.mode === 'caller' &&
      this.offers.all !== active &&
      this.fits(this.offers.all) &&
      sha(JSON.stringify(original(this.offers.all))) === checked
    ) {
      this.declared = this.offers.all;
      this.active = active;
    } else this.select(active);
  }
  observed(parts: Part[]) {
    this.guarded ||= parts.some((p) => !plain(p));
  }
  unbound() {
    if (this.declared) throw offerMismatch();
  }
  current(wire: { toolConfig?: Record<string, unknown> }, choice: ToolChoicePolicy | undefined) {
    const live = this.offers.current;
    if (!this.declared) {
      this.declared =
        this.replay.mode === 'caller' && this.fits(this.offers.all) ? this.offers.all : live;
      this.active = live;
    } else this.select(live);
    const callable = this.replay.mode === 'caller' ? this.replay.caller : live;
    if (choice?.mode === 'tool') {
      if (!callable.some((t) => t.name === choice.name)) throw offerMismatch();
      return; // The ordinary encoder already sends ANY with this one name.
    }
    if (!callable.length || choice?.mode === 'none') {
      if (this.declared.length) wire.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    } else if (callable.length !== this.declared.length) {
      wire.toolConfig = {
        functionCallingConfig: {
          mode: choice?.mode === 'required' ? 'ANY' : 'VALIDATED',
          allowedFunctionNames: callable.map((t) => t.name),
        },
      };
    }
  }
  private fits(catalog: Catalog) {
    const previous = this.measured.get(catalog);
    if (previous !== undefined) return previous;
    try {
      chargeJson(geminiTools(catalog), new JsonByteBudget(LIMITS.contextBytes, catalogLimit));
    } catch (e) {
      if (!(e instanceof Fault) || e.code !== 'context_limit') throw e;
      this.measured.set(catalog, false);
      return false;
    }
    this.measured.set(catalog, true);
    return true;
  }
  private select(next: Catalog) {
    if (this.active === next) return;
    this.active = next;
    if (!this.declared || this.declared === next) {
      this.declared = next;
      return;
    }
    if (!this.guarded) {
      if (!this.fits(next)) throw catalogLimit();
      this.declared = next;
      return;
    }
    const available = new Map(this.declared.map((t) => [t.name, t]));
    for (const t of next) {
      const old = available.get(t.name);
      if (!old)
        throw new Fault(
          'provider_state_unsupported',
          'This Gemini turn cannot add function declarations without invalidating its signed or opaque history.',
          503,
        );
      if (!sameModelTool(old, t)) throw offerMismatch();
    }
  }
}
