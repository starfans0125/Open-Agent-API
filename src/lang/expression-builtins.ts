import { Fault } from '../core/util.js';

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

export function evalBuiltinCall(name: string, args: unknown[]): unknown {
  switch (name) {
    case 'len': {
      const v = args[0];
      if (typeof v === 'string' || Array.isArray(v)) return v.length;
      if (v && typeof v === 'object') return Object.keys(v).length;
      return 0;
    }
    case 'includes': {
      const [haystack, needle] = args;
      if (typeof haystack === 'string') return haystack.includes(String(needle ?? ''));
      if (Array.isArray(haystack)) return haystack.includes(needle);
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
      const nums = args.map(Number).filter((n) => !Number.isNaN(n));
      return nums.length ? Math.min(...nums) : null;
    }
    case 'max': {
      const nums = args.map(Number).filter((n) => !Number.isNaN(n));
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
    case 'keys':
      return args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
        ? Object.keys(args[0] as Record<string, unknown>)
        : [];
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
      const out = arr
        .map((x) => (x === null || x === undefined ? '' : String(x)))
        .join(String(sep ?? ','));
      if (out.length > 65536) {
        throw new Fault('expression_budget_exceeded', 'Joined string exceeds 64 KiB.');
      }
      return out;
    }
    case 'split': {
      const [str, sep] = args;
      if (typeof str !== 'string') return [];
      return str.split(String(sep ?? ',')).slice(0, 256);
    }
    case 'slice': {
      const [target, start, end] = args;
      const s = Number(start ?? 0);
      const e = end === undefined ? undefined : Number(end);
      if (Array.isArray(target) || typeof target === 'string') {
        return target.slice(
          Number.isNaN(s) ? 0 : s,
          e !== undefined && !Number.isNaN(e) ? e : undefined,
        );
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
      return arr.map((item) =>
        item && typeof item === 'object' && Object.hasOwn(item as object, key)
          ? (item as Record<string, unknown>)[key]
          : null,
      );
    }
    case 'compact':
      return Array.isArray(args[0])
        ? args[0].filter((x) => x !== null && x !== undefined && x !== false && x !== '')
        : [];
    case 'unique':
      return Array.isArray(args[0]) ? [...new Set(args[0])] : [];
    case 'sum':
      return Array.isArray(args[0])
        ? args[0].reduce((acc: number, v) => acc + (Number(v) || 0), 0)
        : 0;
    case 'avg':
      return Array.isArray(args[0]) && args[0].length > 0
        ? args[0].reduce((acc: number, v) => acc + (Number(v) || 0), 0) / args[0].length
        : 0;
    case 'json':
      return JSON.stringify(args[0] ?? null);
    default:
      throw new Fault('invalid_expression', `Unknown safe function: ${name}`);
  }
}
