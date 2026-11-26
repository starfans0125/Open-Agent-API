import { types } from 'node:util';
import { Fault } from '../core/util.js';
import { LIMITS } from '../core/limits.js';

export const EXPRESSION_COLLECTION_LIMIT = 262_144;
export const GRAPH_COLLECTION_LIMIT = 4 * EXPRESSION_COLLECTION_LIMIT;
export const FOREACH_COLLECTION_LIMIT = GRAPH_COLLECTION_LIMIT;
export const FOREACH_ARGUMENT_TEXT_BYTES = LIMITS.nodeMessageBytes;
export const GRAPH_EXPANSION_TEXT_BYTES = LIMITS.nodeMessageBytes;
export const EXPRESSION_JSON_TEXT_BYTES = GRAPH_EXPANSION_TEXT_BYTES;

// On an own key this intrinsic detects a getter without invoking it or allocating a descriptor.
const lookupGetter = Object.getOwnPropertyDescriptor(Object.prototype, '__lookupGetter__')
  ?.value as ((this: object, key: string | number) => unknown) | undefined;

function inspectArray(array: unknown[], length: number, enqueue: (v: unknown) => void): boolean {
  if (typeof lookupGetter !== 'function' || types.isProxy(array)) {
    for (let i = 0; i < length; i++) enqueue(Object.getOwnPropertyDescriptor(array, i)?.value);
    return false;
  }
  let flat = true;
  for (let i = 0; i < length; i++) {
    if (!Object.hasOwn(array, i)) continue;
    if (lookupGetter.call(array, i) !== undefined) {
      flat = false;
      continue;
    }
    const member = array[i];
    if (member !== null && typeof member === 'object') flat = false;
    enqueue(member);
  }
  return flat;
}

export class CollectionBudget {
  constructor(
    private remaining: number,
    private readonly message: string,
  ) {}

  scan(slots: number): void {
    this.remaining -= slots;
    if (this.remaining < 0) throw new Fault('expression_budget_exceeded', this.message);
  }

  /** Returns true for a root array with no indexed getters or object values at inspection. */
  visitShape(value: unknown, preserveAliases = false, onText?: (text: string) => void): boolean {
    if (typeof value === 'string') onText?.(value);
    if (!value || typeof value !== 'object') return false;
    const stack = [value];
    let flatRoot = false;
    let seen: WeakSet<object> | undefined;
    const enqueue = (v: unknown) => {
      if (onText && typeof v === 'string') onText(v);
      if (v && typeof v === 'object') {
        if (preserveAliases) {
          seen ??= new WeakSet([value]);
          if (seen.has(v)) return;
          seen.add(v);
        }
        stack.push(v);
      }
    };
    while (stack.length) {
      const next = stack.pop()!;
      if (Array.isArray(next)) {
        const length = next.length;
        this.scan(length);
        const flat = inspectArray(next, length, enqueue);
        if (next === value) flatRoot = flat;
      } else {
        const keys = Object.keys(next);
        this.scan(keys.length);
        for (const key of keys) {
          onText?.(key);
          enqueue(Object.getOwnPropertyDescriptor(next, key)?.value);
        }
      }
    }
    return flatRoot;
  }
}

export class TextBudget {
  constructor(
    private remaining: number,
    private readonly message: string,
  ) {}

  check(bytes: number): void {
    if (bytes > this.remaining) throw new Fault('expression_budget_exceeded', this.message);
  }

  charge(bytes: number): void {
    this.check(bytes);
    this.remaining -= bytes;
  }

  chargeText(text: string): void {
    this.check(text.length);
    this.charge(Buffer.byteLength(text));
  }

  draft(message: string): TextBudget {
    return new TextBudget(this.remaining, message);
  }
}

/** Limit the text retained for a prepared map in addition to its collection slots. */
export class PreparedArgumentsBudget {
  private readonly text = new TextBudget(
    FOREACH_ARGUMENT_TEXT_BYTES,
    'Foreach prepared argument text exceeded its byte budget.',
  );

  constructor(private readonly collection: CollectionBudget) {}

  expansionDraft(): TextBudget {
    // Rendering gets a provisional allowance; reserve charges the complete argument only once.
    return this.text.draft('Foreach argument text expansion exceeded its byte budget.');
  }

  reserve(value: Record<string, unknown>): void {
    this.collection.visitShape(value, true, (text) => this.text.chargeText(text));
  }
}

/** Charge variable-sized data work independently of the size of the expression AST. */
export class ExpressionBudget extends CollectionBudget {
  private nodes = 0;

  constructor(
    private readonly shared?: CollectionBudget,
    private expansion?: TextBudget,
  ) {
    super(EXPRESSION_COLLECTION_LIMIT, 'Expression collection work exceeded its item budget.');
  }

  jsonText(): TextBudget {
    return (this.expansion ??= new TextBudget(
      EXPRESSION_JSON_TEXT_BYTES,
      'Expression JSON output exceeded its byte budget.',
    ));
  }

  node(): void {
    if (++this.nodes > 1024)
      throw new Fault('expression_budget_exceeded', 'Expression evaluation exceeded step budget.');
  }

  override scan(slots: number): void {
    super.scan(slots);
    this.shared?.scan(slots);
  }

  copy(value: unknown): unknown {
    // Budget failures are not missing values and must not be swallowed by ?? defaults.
    this.visitShape(value, true);
    try {
      return structuredClone(value);
    } catch {
      return null;
    }
  }
}
