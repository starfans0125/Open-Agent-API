import type { AgentBundle } from './contracts.js';
import { Fault, sha } from './util.js';

type Content = Omit<AgentBundle, 'digest'>;
export type BundleOrder = (a: string, b: string) => number;
const ordinal: BundleOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Legacy selection only chooses an encoder. The full SHA-256 must still match. */
function historical(locale: string): Intl.Collator {
  try {
    if (locale.length <= 128 && Intl.Collator.supportedLocalesOf([locale]).length === 1)
      return new Intl.Collator(locale);
  } catch {
    /* Invalid BCP 47 tag. */
  }
  throw new Fault(
    'invalid_bundle_locale',
    'Choose a supported BCP 47 locale for legacy bundle ordering.',
  );
}
export const bundleBuildOrder = (legacyLocale?: string): BundleOrder =>
  legacyLocale === undefined ? ordinal : historical(legacyLocale).compare;

function encode(value: unknown, order: BundleOrder): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => encode(v, order)).join(',') + ']';
  return (
    '{' +
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => order(a, b))
      .map(([k, v]) => JSON.stringify(k) + ':' + encode(v, order))
      .join(',') +
    '}'
  );
}
export function bundleDigest(content: Content, order: BundleOrder = ordinal): string {
  return sha(encode(content, order));
}

// Only key order can vary during verification: the received array order and all
// scalar values are fixed. Keep original key sequences so historical collation ties
// still preserve insertion order. Do not copy attachment strings into this comparison.
function keyShapes(content: Content): string[][] {
  const shapes = new Map<string, string[]>();
  function visit(v: unknown) {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const item of v) visit(item);
      return;
    }
    const entries = Object.entries(v).filter(([, item]) => item !== undefined);
    if (entries.length > 1) {
      const keys = entries.map(([k]) => k),
        id = JSON.stringify(keys);
      if (!shapes.has(id)) shapes.set(id, keys);
    }
    for (const [, item] of entries) visit(item);
  }
  visit(content);
  return [...shapes.values()];
}

let defaults: Intl.Collator[] | undefined;
function* historicalOrders() {
  // Earlier v1 writers used the host default. Also recognize the project's English and Chinese
  // release environments, and at most one explicitly configured historical origin.
  yield* (defaults ??= [
    new Intl.Collator(),
    new Intl.Collator('en-US'),
    new Intl.Collator('zh-CN'),
  ]);
  const configured = process.env.OAA_LEGACY_BUNDLE_LOCALE;
  if (configured) yield historical(configured);
}
export function matchesBundleDigest(content: Content, expected: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  if (bundleDigest(content) === expected) return true;
  const shapes = keyShapes(content),
    layout = (order: BundleOrder) => shapes.map((keys) => [...keys].sort(order));
  const tried = [layout(ordinal)],
    locales = new Set<string>();
  for (const collator of historicalOrders()) {
    const name = collator.resolvedOptions().locale;
    if (locales.has(name)) continue;
    locales.add(name);
    const next = layout(collator.compare);
    if (tried.some((prior) => prior.every((keys, i) => keys.every((k, j) => k === next[i]![j]))))
      continue;
    tried.push(next);
    if (bundleDigest(content, collator.compare) === expected) return true;
  }
  return false;
}
