import { Fault } from '../core/util.js';
import type { ExpressionBudget } from './expression-budget.js';
import { stringifyBounded } from './bounded-json.js';

export const SAFE_FUNCTIONS = new Set([
  'len',
  'includes',
  'startsWith',
  'endsWith',
  'lower',
  'upper',
  'trim',
  'min',
  'max',
  'round',
  'abs',
  'coalesce',
  'keys',
  'has',
  'join',
  'split',
  'slice',
  'pluck',
  'compact',
  'unique',
  'sum',
  'avg',
  'json',
]);

// Borrow only a read-only first argument; the evaluator still detaches results that may alias it.
export const BORROW_FIRST_ARGUMENT = new Set([
  'len',
  'keys',
  'has',
  'includes',
  'join',
  'slice',
  'pluck',
  'compact',
  'unique',
  'sum',
  'avg',
]);
export const MAY_RETURN_BORROWED_VALUES = new Set(['slice', 'pluck', 'compact', 'unique']);

function arrayIndex(value: number, length: number): number {
  const whole = Math.trunc(value);
  return Math.min(length, Math.max(0, whole < 0 ? length + whole : whole));
}

function toNumeric(value: unknown, budget: ExpressionBudget): number {
  if (Array.isArray(value)) budget.visitShape(value);
  return Number(value);
}

function toText(value: unknown, budget: ExpressionBudget): string {
  if (Array.isArray(value)) budget.visitShape(value);
  return String(value);
}

export function expressionArrayIncludes(
  array: unknown[],
  value: unknown,
  budget: ExpressionBudget,
): boolean {
  budget.scan(array.length);
  return Array.prototype.includes.call(array, value);
}

export function evalBuiltinCall(name: string, args: unknown[], budget: ExpressionBudget): unknown {
  switch (name) {
    case 'len': {
      const v = args[0];
      if (typeof v === 'string' || Array.isArray(v)) return v.length;
      if (v && typeof v === 'object') {
        const count = Object.keys(v).length;
        budget.scan(count);
        return count;
      }
      return 0;
    }
    case 'includes': {
      const [haystack, needle] = args;
      if (typeof haystack === 'string') return haystack.includes(String(needle ?? ''));
      if (Array.isArray(haystack)) return expressionArrayIncludes(haystack, needle, budget);
      return false;
    }
    case 'startsWith':
      return typeof args[0] === 'string' && args[0].startsWith(String(args[1] ?? ''));
    case 'endsWith':
      return typeof args[0] === 'string' && args[0].endsWith(String(args[1] ?? ''));
    case 'lower':
      return typeof args[0] === 'string' ? args[0].toLowerCase() : '';
    case 'upper':
      return typeof args[0] === 'string' ? args[0].toUpperCase() : '';
    case 'trim':
      return typeof args[0] === 'string' ? args[0].trim() : '';
    case 'min': {
      const nums = args.map((value) => toNumeric(value, budget)).filter((n) => !Number.isNaN(n));
      return nums.length ? Math.min(...nums) : null;
    }
    case 'max': {
      const nums = args.map((value) => toNumeric(value, budget)).filter((n) => !Number.isNaN(n));
      return nums.length ? Math.max(...nums) : null;
    }
    case 'round':
      return typeof args[0] === 'number' ? Math.round(args[0]) : Number.NaN;
    case 'abs':
      return typeof args[0] === 'number' ? Math.abs(args[0]) : Number.NaN;
    case 'coalesce':
      for (const item of args) {
        if (item !== null && item !== undefined) return item;
      }
      return null;
    case 'keys': {
      const keys =
        args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
          ? Object.keys(args[0] as Record<string, unknown>)
          : [];
      budget.scan(keys.length);
      return keys;
    }
    case 'has':
      return (
        Boolean(args[0]) &&
        typeof args[0] === 'object' &&
        !Array.isArray(args[0]) &&
        typeof args[1] === 'string' &&
        !['__proto__', 'prototype', 'constructor'].includes(args[1]) &&
        Object.hasOwn(args[0] as object, args[1])
      );
    case 'join': {
      const [arr, sep] = args;
      if (!Array.isArray(arr)) return '';
      budget.scan(arr.length);
      const separator = toText(sep ?? ',', budget);
      let out = '';
      for (let i = 0; i < arr.length; i++) {
        const between = i ? separator : '';
        const item: unknown = arr[i];
        const text = item === null || item === undefined ? '' : toText(item, budget);
        if (out.length + between.length + text.length > 65536)
          throw new Fault('expression_budget_exceeded', 'Joined string exceeds 64 KiB.');
        out += between + text;
      }
      return out;
    }
    case 'split': {
      const [str, sep] = args;
      if (typeof str !== 'string') return [];
      return str.split(toText(sep ?? ',', budget), 256);
    }
    case 'slice': {
      const [target, start, end] = args;
      const s = toNumeric(start ?? 0, budget);
      const e = end === undefined ? undefined : toNumeric(end, budget);
      if (Array.isArray(target) || typeof target === 'string') {
        const first = Number.isNaN(s) ? 0 : s;
        const last = e !== undefined && !Number.isNaN(e) ? e : undefined;
        if (typeof target === 'string') return target.slice(first, last);
        const start = arrayIndex(first, target.length);
        const size = Math.max(0, arrayIndex(last ?? target.length, target.length) - start);
        budget.scan(size);
        const result = Array<unknown>(size);
        for (let i = 0; i < size; i++) {
          const slot = Object.getOwnPropertyDescriptor(target, start + i);
          if (slot && 'value' in slot) result[i] = slot.value;
        }
        return result;
      }
      return [];
    }
    case 'pluck': {
      const [arr, key] = args;
      if (
        !Array.isArray(arr) ||
        typeof key !== 'string' ||
        ['__proto__', 'prototype', 'constructor'].includes(key)
      )
        return [];
      budget.scan(arr.length);
      const values = Array<unknown>(arr.length);
      for (let i = 0; i < arr.length; i++) {
        const slot = Object.getOwnPropertyDescriptor(arr, i);
        if (!slot || !('value' in slot)) continue;
        const item: unknown = slot.value;
        const field =
          item && typeof item === 'object' ? Object.getOwnPropertyDescriptor(item, key) : undefined;
        values[i] = field && 'value' in field ? field.value : null;
      }
      return values;
    }
    case 'compact': {
      if (!Array.isArray(args[0])) return [];
      budget.scan(args[0].length);
      const items: unknown[] = [];
      for (let i = 0; i < args[0].length; i++) {
        const x: unknown = Object.getOwnPropertyDescriptor(args[0], i)?.value;
        if (x !== null && x !== undefined && x !== false && x !== '') items.push(x);
      }
      return items;
    }
    case 'unique': {
      if (!Array.isArray(args[0])) return [];
      budget.scan(args[0].length);
      const values = new Set<unknown>();
      for (let i = 0; i < args[0].length; i++)
        values.add(Object.getOwnPropertyDescriptor(args[0], i)?.value);
      return [...values];
    }
    case 'sum':
    case 'avg': {
      if (!Array.isArray(args[0]) || !args[0].length) return 0;
      budget.scan(args[0].length);
      const total = Array.prototype.reduce.call(
        args[0],
        (acc: unknown, v: unknown) => (acc as number) + (toNumeric(v, budget) || 0),
        0,
      ) as number;
      return name === 'avg' ? total / args[0].length : total;
    }
    case 'json': {
      budget.visitShape(args[0]);
      return stringifyBounded(args[0] ?? null, budget.jsonText());
    }
    default:
      throw new Fault('invalid_expression', `Unknown safe function: ${name}`);
  }
}
