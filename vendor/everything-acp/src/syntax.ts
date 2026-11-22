import { z } from 'zod';
import { AdapterError } from './types.js';

export const GRAMMAR_VERSION = 1;
export const SYNTAX_LIMITS = { depth: 64, nodes: 100_000, bytes: 4_000_000 } as const;
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const roots = new Set(['prompt', 'task', 'history', 'sessionId', 'state', 'response', 'peerResult', 'requestId']);
const pointerPattern = /^(?:\/(?:[^~]|~[01])*)*$(?![\s\S])/;
const variablePattern = /^[A-Za-z][A-Za-z0-9_]*(?:\.(?:[A-Za-z_][A-Za-z0-9_]*|0|[1-9][0-9]*))*$(?![\s\S])/;
const interpolationPattern = /\{\{([^{}]*)\}\}/g;

export function pointerKeys(path: string): string[] {
  if (path.length > 4096 || !pointerPattern.test(path)) throw new AdapterError('recipe_mapping', 'Invalid JSON Pointer: use an empty root or /segments with only ~0 and ~1 escapes.');
  const keys = path === '' ? [] : path.slice(1).split('/').map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'));
  if (keys.some(key => forbidden.has(key))) throw new AdapterError('recipe_mapping', 'Unsafe mapping path.');
  return keys;
}

export const pointerSchema = z.string().max(4096).regex(pointerPattern, 'Invalid JSON Pointer escape or path').refine(path => {
  try { pointerKeys(path); return true; } catch { return false; }
}, 'Unsafe mapping path');

export const dotPathSchema = z.string().min(1).max(4096).refine(path => path.split('.').every(key => key.length > 0 && !forbidden.has(key)), 'Use non-empty, safe dot-separated field names');

export function variableKeys(path: string): string[] {
  const keys = path.split('.');
  if (keys.some(key => forbidden.has(key))) throw new AdapterError('recipe_template', 'Unsafe template variable.');
  if (!roots.has(keys[0]!)) throw new AdapterError('recipe_template', `Unknown template variable: ${keys[0]}`);
  if (path.length > 4096 || !variablePattern.test(path)) throw new AdapterError('recipe_template', 'Invalid template variable path.');
  return keys;
}

export function validateStringTemplate(template: string): void {
  const literal = template.replace(interpolationPattern, (_match, path: string) => { variableKeys(path); return ''; });
  if (literal.includes('{{') || literal.includes('}}')) throw new AdapterError('recipe_template', 'Malformed {{variable}} interpolation.');
}

// Validate before Zod or recursive rendering, including callers that supply JS
// objects instead of reading a JSON file. Getters and cycles are never executed.
export function validateJson(value: unknown, kind = 'manifest_syntax', limits: { depth: number; nodes: number; bytes: number } = SYNTAX_LIMITS): void {
  let nodes = 0, bytes = 0;
  const ancestors = new Set<object>();
  const addBytes = (text: string) => { bytes += Buffer.byteLength(text); };
  function visit(item: unknown, depth: number): void {
    if (++nodes > limits.nodes || depth > limits.depth) throw new AdapterError(kind, 'JSON exceeds the grammar depth or node limit.');
    if (item === null || typeof item === 'boolean') bytes += 5;
    else if (typeof item === 'string') addBytes(item);
    else if (typeof item === 'number' && Number.isFinite(item)) {
      if (Number.isInteger(item) && !Number.isSafeInteger(item)) throw new AdapterError(kind, 'Unsafe JSON integer; encode large integer identifiers and values as strings.');
      bytes += 24;
    }
    else if (typeof item === 'object') {
      if (ancestors.has(item)) throw new AdapterError(kind, 'Cyclic JSON is not supported.');
      const array = Array.isArray(item);
      if (array && item.length > limits.nodes) throw new AdapterError(kind, 'JSON exceeds the grammar node limit.');
      if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) throw new AdapterError(kind, 'Use only plain JSON objects, not class instances.');
      ancestors.add(item); bytes += 2;
      const descriptors = Object.getOwnPropertyDescriptors(item);
      if (Object.getOwnPropertySymbols(item).length) throw new AdapterError(kind, 'JSON must not contain symbol keys.');
      if (array && Object.keys(descriptors).length !== (item as unknown[]).length + 1) throw new AdapterError(kind, 'Sparse arrays or custom array properties are not JSON.');
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (array && key === 'length') continue;
        if (!descriptor.enumerable || !('value' in descriptor) || (array && !/^(0|[1-9][0-9]*)$/.test(key))) throw new AdapterError(kind, 'JSON must contain only enumerable data properties.');
        addBytes(key); visit(descriptor.value, depth + 1);
      }
      ancestors.delete(item);
    } else throw new AdapterError(kind, 'Use finite JSON values; undefined, functions and BigInt are not supported.');
    if (bytes > limits.bytes) throw new AdapterError(kind, 'JSON exceeds the grammar byte limit.');
  }
  visit(value, 0);
}

export function parseProtocolJson(text: string, kind: string, maxBytes: number): unknown {
  if (Buffer.byteLength(text) > maxBytes) throw new AdapterError('output_limit', 'JSON response exceeded maxOutputBytes.');
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new AdapterError(kind, 'Backend returned malformed JSON.'); }
  validateJson(value, kind, { ...SYNTAX_LIMITS, bytes: Math.max(maxBytes, SYNTAX_LIMITS.bytes) });
  return value;
}

export function validateTemplate(template: unknown): void {
  if (template === undefined) return;
  validateJson(template);
  function visit(value: unknown): void {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== 'object') return;
    const entries = Object.entries(value);
    if (entries.length === 1 && entries[0]![0] === '$eacp') {
      if (typeof entries[0]![1] !== 'string') throw new AdapterError('recipe_template', '$eacp requires a variable path string.');
      variableKeys(entries[0]![1]); return;
    }
    for (const [key, item] of entries) {
      if (forbidden.has(key)) throw new AdapterError('recipe_template', 'Unsafe template key.');
      visit(item);
    }
  }
  visit(template);
}

export function canonicalize<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => canonicalize(item)) as T;
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonicalize(item)])) as T;
  return value;
}

export function canonicalJson(value: unknown): string {
  validateJson(value);
  return JSON.stringify(canonicalize(value));
}

export function interpolate(template: string, context: Record<string, unknown>, url: boolean | 'job' = false): string {
  validateStringTemplate(template);
  return template.replace(interpolationPattern, (_match, path: string) => {
    const value = variable(context, path);
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw new AdapterError('recipe_template', 'Path and argv variables must be scalar.');
    if (url === 'job' && path.startsWith('state.') && typeof value === 'string' && (!value.trim() || value === '.' || value === '..')) {
      throw new AdapterError('recipe_mapping', 'A job handle cannot be blank or a relative path segment.');
    }
    return url ? encodeURIComponent(String(value)) : String(value);
  });
}

function variable(context: Record<string, unknown>, path: string): unknown {
  let value: unknown = context;
  for (const key of variableKeys(path)) {
    if (value === null) return null;
    if (typeof value !== 'object' || !Object.hasOwn(value, key)) throw new AdapterError('recipe_template', `Template variable is unavailable: ${path}`);
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export function renderTemplate(template: unknown, context: Record<string, unknown>): unknown {
  validateTemplate(template);
  function render(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(render);
    if (!value || typeof value !== 'object') return value;
    const object = value as Record<string, unknown>;
    if (Object.keys(object).length === 1 && typeof object.$eacp === 'string') return variable(context, object.$eacp);
    return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, render(item)]));
  }
  return render(template);
}

export function select(value: unknown, path: string): unknown {
  for (const key of pointerKeys(path)) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
