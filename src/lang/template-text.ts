import type { TextBudget } from './expression-budget.js';

const high = (code: number) => code >= 0xd800 && code <= 0xdbff;
const low = (code: number) => code >= 0xdc00 && code <= 0xdfff;

export const templateReferences = /\{\{(\$?[A-Za-z0-9_-]+(?:#[^}]*)?)\}\}/g;

function chargeQuoted(text: string, budget: TextBudget): void {
  budget.check(text.length + 2);
  budget.charge(2);
  for (let from = 0; from < text.length;) {
    let to = Math.min(text.length, from + 4096);
    if (to < text.length && high(text.charCodeAt(to - 1)) && low(text.charCodeAt(to))) to--;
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

function stringifyBounded(value: object, budget: TextBudget): string | undefined {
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

/** Check before concatenating segments, including JSON values expanded into the template. */
export function renderBoundedTemplate(
  template: string,
  resolve: (ref: string) => unknown,
  budget: TextBudget,
): string {
  const parts: string[] = [];
  let leadingSurrogate = '';
  const push = (text: string) => {
    budget.chargeText(text);
    parts.push(text);
  };
  const flush = () => {
    if (leadingSurrogate) push(leadingSurrogate);
    leadingSurrogate = '';
  };
  const append = (text: string) => {
    if (!text.length) return;
    // Two segments can together form one UTF-8 code point, even across an empty substitution.
    if (leadingSurrogate && low(text.charCodeAt(0))) {
      push(leadingSurrogate + text[0]);
      leadingSurrogate = '';
      text = text.slice(1);
    } else flush();
    if (high(text.charCodeAt(text.length - 1))) {
      leadingSurrogate = text.at(-1)!;
      text = text.slice(0, -1);
    }
    if (text.length) push(text);
  };
  let from = 0;
  for (const match of template.matchAll(templateReferences)) {
    append(template.slice(from, match.index));
    const value = resolve(match[1]!);
    if (value && typeof value === 'object') {
      flush();
      const serialized = stringifyBounded(value, budget);
      if (serialized === undefined) append('undefined');
      else parts.push(serialized);
    } else append(String(value ?? ''));
    from = match.index + match[0].length;
  }
  append(template.slice(from));
  flush();
  return parts.join('');
}
