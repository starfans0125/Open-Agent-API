import { Fault } from '../core/util.js';

export const EXPRESSION_COLLECTION_LIMIT = 262_144;

/** Charge variable-sized data work independently of the size of the expression AST. */
export class ExpressionBudget {
  private nodes = 0;
  private remaining = EXPRESSION_COLLECTION_LIMIT;

  node(): void {
    if (++this.nodes > 1024)
      throw new Fault('expression_budget_exceeded', 'Expression evaluation exceeded step budget.');
  }

  scan(slots: number): void {
    this.remaining -= slots;
    if (this.remaining < 0)
      throw new Fault(
        'expression_budget_exceeded',
        'Expression collection work exceeded its item budget.',
      );
  }

  visitShape(value: unknown, preserveAliases = false): void {
    if (!value || typeof value !== 'object') return;
    const stack = [value];
    const seen = preserveAliases ? new WeakSet<object>(stack) : undefined;
    const enqueue = (obj: object, key: string | number) => {
      const v: unknown = Object.getOwnPropertyDescriptor(obj, key)?.value;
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
        for (const key of keys) enqueue(next, key);
      }
    }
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
