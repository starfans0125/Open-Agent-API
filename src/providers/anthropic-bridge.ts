import type { AgentDefinition, ToolCall } from '../core/contracts.js';
import { chargeJson, JsonByteBudget } from '../core/bounded-json.js';
import { LIMITS } from '../core/limits.js';
import type { BridgeOfferMode, BridgeToolOffer } from '../core/tool-choice.js';
import { Fault, sha } from '../core/util.js';
import { anthropicControls, type NativeTurnControls } from './structured-wire.js';
import { buildToolDefs, type ModelToolDefinition } from './model-tools.js';

type AnthropicTool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};
export type AnthropicMessage = {
  role: 'user' | 'assistant' | 'system';
  content: Record<string, unknown>[];
};
export const INLINE_TOOLS_BETA = 'inline-tools-2026-09-15';
type Catalog = AnthropicTool[];
type Replay = NonNullable<NativeTurnControls['bridgeReplay']>;
const mismatch = () =>
  new Fault(
    'provider_state_mismatch',
    'The stored tool declaration history cannot be verified for this continuation.',
    409,
  );

function sameTool(a: AnthropicTool, b: AnthropicTool) {
  return (
    a.name === b.name &&
    a.description === b.description &&
    (a.input_schema === b.input_schema ||
      JSON.stringify(a.input_schema) === JSON.stringify(b.input_schema))
  );
}
const sameCatalog = (a: Catalog, b: Catalog) =>
  a.length === b.length && a.every((t, i) => sameTool(t, b[i]!));

// Only transparent client text and function calls can move to a new top-level catalog.
// Treat signed, extended and future block types as prefix-bound without interpreting them.
function plain(block: Record<string, unknown>): boolean {
  if (block.type === 'text')
    return (
      typeof block.text === 'string' &&
      Object.keys(block).every((k) => k === 'type' || k === 'text')
    );
  if (block.type !== 'tool_use') return false;
  return (
    typeof block.id === 'string' &&
    typeof block.name === 'string' &&
    !!block.input &&
    typeof block.input === 'object' &&
    !Array.isArray(block.input) &&
    Object.keys(block).every((k) => ['type', 'id', 'name', 'input'].includes(k))
  );
}

export function checkAnthropicToolProjection(items: Record<string, unknown>[], calls: ToolCall[]) {
  const native = items.filter((b) => b.type === 'tool_use');
  if (
    native.length !== calls.length ||
    calls.some((c, i) => {
      const b = native[i]!;
      return (
        b.id !== c.id ||
        b.name !== c.name ||
        !b.input ||
        typeof b.input !== 'object' ||
        Array.isArray(b.input) ||
        JSON.stringify(b.input) !== JSON.stringify(c.arguments)
      );
    })
  )
    throw new Fault(
      'invalid_provider_state',
      'Stored Anthropic tool calls do not match the normalized turn.',
      502,
    );
}

/** Reconstruct each historical request before checking its v1 hash. Current execution authority is separate. */
class AnthropicBridgeHistory {
  private base?: Catalog;
  private declared?: Catalog;
  private readonly definitions = new Map<string, AnthropicTool>();
  private readonly callerNames: Set<string>;
  private readonly inlineBytes = new JsonByteBudget(
    LIMITS.contextBytes,
    () =>
      new Fault(
        'context_limit',
        'Anthropic tool changes exceed the replay context byte budget.',
        409,
      ),
  );
  private guarded = false;
  private stamped = false;
  private legacyMode?: BridgeOfferMode;
  usesInline = false;

  constructor(
    private replay: Replay,
    private catalogs: Record<BridgeOfferMode, Catalog>,
    live: Catalog,
    private inline: boolean,
  ) {
    // Reuse identical catalogs across ordinary turns without comparing each schema again.
    this.callerNames = new Set(replay.caller.map((t) => t.name));
    const unique: Catalog[] = [];
    for (const mode of ['all', 'caller', 'published'] as const) {
      const previous = unique.find((tools) => sameCatalog(tools, catalogs[mode]));
      if (previous) catalogs[mode] = previous;
      else unique.push(catalogs[mode]);
    }
    if (!sameCatalog(catalogs[replay.mode], live)) throw mismatch();
  }

  get tools(): Catalog {
    return this.base ?? this.catalogs[this.replay.mode];
  }

  beforeAssistant(
    offer: BridgeToolOffer | undefined,
    checkedPrefix: string,
    system: string,
    messages: AnthropicMessage[],
  ) {
    let mode: BridgeOfferMode;
    if (offer) {
      if (offer.grant !== this.replay.grant || !Object.hasOwn(this.catalogs, offer.mode))
        throw mismatch();
      this.stamped = true;
      mode = offer.mode;
    } else {
      // An upgraded run can have an unstamped prefix, never an unverified gap between stamped turns.
      if (this.stamped) throw mismatch();
      this.legacyMode ??= this.replay.legacy.find(
        (candidate) =>
          checkedPrefix ===
          sha(JSON.stringify({ system, tools: this.catalogs[candidate], messages })),
      );
      if (!this.legacyMode) throw mismatch();
      mode = this.legacyMode;
    }
    this.select(mode, messages);
  }

  observed(items: Record<string, unknown>[], calls: ToolCall[]) {
    checkAnthropicToolProjection(items, calls);
    this.guarded ||= items.some((b) => !plain(b));
  }
  current(messages: AnthropicMessage[], wire: ReturnType<typeof anthropicControls>) {
    this.select(this.replay.mode, messages);
    if (this.tools.length) wire.tools = this.tools;
    else delete wire.tools;
    if (!this.catalogs[this.replay.mode].length && (this.tools.length || this.usesInline))
      wire.tool_choice = { type: 'none' };
  }

  private reset(tools: Catalog) {
    this.base = this.declared = tools;
    this.definitions.clear();
    for (const tool of tools) this.definitions.set(tool.name, tool);
  }

  private select(mode: BridgeOfferMode, messages: AnthropicMessage[]) {
    const next = this.catalogs[mode];
    if (!this.base || !this.declared) {
      this.reset(next);
      return;
    }
    if (next === this.declared || !next.length) return; // none is a request control, not a tool removal.
    if (messages.at(-1)?.role !== 'user') throw mismatch();
    if (!this.guarded) {
      this.reset(next);
      return;
    }
    if (!this.inline)
      throw new Fault(
        'provider_state_unsupported',
        'Changing tools while preserving opaque Anthropic history requires an endpoint configured for inline tool changes.',
        503,
      );
    const names = new Set(next.map((t) => t.name)),
      prior = new Set(this.declared.map((t) => t.name));
    const changes: Record<string, unknown>[] = [];
    for (const t of this.declared)
      if (!names.has(t.name))
        changes.push({ type: 'tool_removal', tool: { type: 'tool_reference', name: t.name } });
    for (const t of next) {
      const known = this.definitions.get(t.name);
      if ((known && !sameTool(known, t)) || (!known && this.callerNames.has(t.name)))
        throw mismatch();
      if (prior.has(t.name)) continue;
      changes.push({
        type: 'tool_addition',
        tool: known
          ? { type: 'tool_reference', name: t.name }
          : { type: 'tool_definition', definition: t },
      });
      this.definitions.set(t.name, t);
    }
    if (!changes.length) throw mismatch();
    const update: AnthropicMessage = { role: 'system', content: changes };
    this.inlineBytes.charge(1);
    chargeJson(update, this.inlineBytes);
    messages.push(update);
    this.declared = next;
    this.usesInline = true;
  }
}

export function anthropicRequestTools(
  agent: AgentDefinition,
  controls: NativeTurnControls | undefined,
  inline: boolean,
) {
  const raw = (declarations?: ModelToolDefinition[]) =>
    buildToolDefs(agent, declarations).map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  const tools = raw();
  const wire = anthropicControls(controls, tools),
    live = wire.tools?.length ? tools : [];
  const r = controls?.bridgeReplay;
  const history =
    r &&
    new AnthropicBridgeHistory(
      r,
      {
        all: raw([...r.published, ...r.caller]),
        caller: raw(r.caller),
        published: r.published.length ? raw(r.published) : [],
      },
      live,
      inline,
    );
  return { wire, live, history };
}
