import type { TextBudget } from './expression-budget.js';

export const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
export const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function chargeQuoted(text: string, budget: TextBudget): void {
  budget.check(text.length + 2);
  budget.charge(2);
  for (let from = 0; from < text.length;) {
    let to = Math.min(text.length, from + 4096);
    if (
      to < text.length &&
      isHighSurrogate(text.charCodeAt(to - 1)) &&
      isLowSurrogate(text.charCodeAt(to))
    )
      to--;
    budget.charge(Buffer.byteLength(JSON.stringify(text.slice(from, to))) - 2);
    from = to;
  }
}

function unbox(value: unknown): unknown {
  if (value instanceof String) return String.prototype.valueOf.call(value);
  if (value instanceof Number) return Number.prototype.valueOf.call(value);
  if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value);
  return value;
}

export function stringifyBounded(value: unknown, budget: TextBudget): string | undefined {
  const emitted = new WeakSet<object>();
  let root = true;
  // The replacer charges the native serializer before it emits each property or element.
  return JSON.stringify(value, function (this: object, key, member: unknown) {
    const parentIsArray = Array.isArray(this);
    const omitted =
      member === undefined || typeof member === 'symbol' || typeof member === 'function';
    const isRoot = root;
    root = false;
    if (omitted && !parentIsArray) return member;
    if (!isRoot) {
      if (emitted.has(this)) budget.charge(1);
      emitted.add(this);
      if (!parentIsArray) {
        chargeQuoted(key, budget);
        budget.charge(1);
      }
    }
    const scalar = unbox(member);
    if (omitted)
      budget.charge(4); // Empty array slots serialize as null.
    else if (typeof scalar === 'string') chargeQuoted(scalar, budget);
    else if (scalar && typeof scalar === 'object') {
      budget.charge(2);
      emitted.delete(scalar); // A reused object has its own comma count each time it is visited.
    } else budget.charge(JSON.stringify(scalar).length);
    return member;
  });
}
