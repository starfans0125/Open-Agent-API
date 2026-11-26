import { Fault } from '../core/util.js';
import { LIMITS } from '../core/limits.js';

export const EXPRESSION_COLLECTION_LIMIT = 262_144;
export const GRAPH_COLLECTION_LIMIT = 4 * EXPRESSION_COLLECTION_LIMIT;
export const FOREACH_COLLECTION_LIMIT = GRAPH_COLLECTION_LIMIT;
export const FOREACH_ARGUMENT_TEXT_BYTES = LIMITS.nodeMessageBytes;
export const GRAPH_EXPANSION_TEXT_BYTES = LIMITS.nodeMessageBytes;
export const EXPRESSION_JSON_TEXT_BYTES = GRAPH_EXPANSION_TEXT_BYTES;

export class CollectionBudget {
  constructor(
    private remaining: number,
    private readonly message: string,
  ) {}

  scan(slots: number): void {
    this.remaining -= slots;
    if (this.remaining < 0) throw new Fault('expression_budget_exceeded', this.message);
  }

  visitShape(value: unknown, preserveAliases = false, onText?: (text: string) => void): void {
    if (typeof value === 'string') onText?.(value);
    if (!value || typeof value !== 'object') return;
    const stack = [value];
    const seen = preserveAliases ? new WeakSet<object>(stack) : undefined;
    const enqueue = (obj: object, key: string | number) => {
      const v: unknown = Object.getOwnPropertyDescriptor(obj, key)?.value;
      if (onText && typeof v === 'string') onText(v);
      if (v && typeof v === 'object' && !seen?.has(v)) {
        seen?.add(v);
        stack.push(v);
      }
    };
    while (stack.length) {
      const next = stack.pop()!;
      if (Array.isArray(next)) {
        this.scan(next.length);
        for (let i = 0; i < next.length; i++) enqueue(next, i);
      } else {
        const keys = Object.keys(next);
        this.scan(keys.length);
        for (const key of keys) {
          onText?.(key);
          enqueue(next, key);
        }
      }
    }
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
