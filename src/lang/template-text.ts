import type { TextBudget } from './expression-budget.js';
import { isHighSurrogate, isLowSurrogate, stringifyBounded } from './bounded-json.js';

export const templateReferences = /\{\{(\$?[A-Za-z0-9_-]+(?:#[^}]*)?)\}\}/g;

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
    if (leadingSurrogate && isLowSurrogate(text.charCodeAt(0))) {
      push(leadingSurrogate + text[0]);
      leadingSurrogate = '';
      text = text.slice(1);
    } else flush();
    if (isHighSurrogate(text.charCodeAt(text.length - 1))) {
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
