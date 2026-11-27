import type { BridgeOfferMode, BridgeToolOffer } from '../core/tool-choice.js';
import { Fault, sha } from '../core/util.js';
import type { ModelToolDefinition } from './model-tools.js';
import type { NativeTurnControls } from './structured-wire.js';

export type BridgeReplay = NonNullable<NativeTurnControls['bridgeReplay']>;
export const offerMismatch = () =>
  new Fault(
    'provider_state_mismatch',
    'The stored tool declaration history cannot be verified for this continuation.',
    409,
  );

/** Only a catalog rebuilt from the installed publication and the same caller grant may prove a prefix. */
export class VerifiedBridgeOffers<T extends { name: string }> {
  private readonly catalogs: Record<BridgeOfferMode, T[]>;
  private stamped = false;
  private legacy?: BridgeOfferMode;
  constructor(
    private readonly replay: BridgeReplay,
    live: T[],
    compile: (defs: ModelToolDefinition[]) => T[],
    same: (a: T, b: T) => boolean,
  ) {
    this.catalogs = {
      all: compile([...replay.published, ...replay.caller]),
      caller: compile(replay.caller),
      published: replay.published.length ? compile(replay.published) : [],
    };
    const equal = (a: T[], b: T[]) => a.length === b.length && a.every((t, i) => same(t, b[i]!));
    const unique: T[][] = [];
    for (const mode of ['all', 'caller', 'published'] as const) {
      if (new Set(this.catalogs[mode].map((t) => t.name)).size !== this.catalogs[mode].length)
        throw offerMismatch();
      const previous = unique.find((tools) => equal(tools, this.catalogs[mode]));
      if (previous) this.catalogs[mode] = previous;
      else unique.push(this.catalogs[mode]);
    }
    if (!equal(this.current, live)) throw offerMismatch();
  }
  get current(): T[] {
    return this.catalogs[this.replay.mode];
  }
  get all(): T[] {
    return this.catalogs.all;
  }
  historical(
    offer: BridgeToolOffer | undefined,
    checkedDigest: string,
    prefix: (tools: T[]) => unknown,
  ): T[] {
    if (offer) {
      if (offer.grant !== this.replay.grant || !Object.hasOwn(this.catalogs, offer.mode))
        throw offerMismatch();
      this.stamped = true;
      return this.catalogs[offer.mode];
    }
    // Old gateways could only produce one unchanged catalog. Never infer a gap after a stamped turn.
    if (this.stamped) throw offerMismatch();
    this.legacy ??= this.replay.legacy.find(
      (mode) => checkedDigest === sha(JSON.stringify(prefix(this.catalogs[mode]))),
    );
    if (!this.legacy) throw offerMismatch();
    return this.catalogs[this.legacy];
  }
}
