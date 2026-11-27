import { types } from 'node:util';

export class JsonByteBudget {
  constructor(
    protected remaining: number,
    private readonly exceeded: () => Error,
  ) {}

  get remainingBytes(): number {
    return this.remaining;
  }

  check(bytes: number): void {
    if (bytes > this.remaining) throw this.exceeded();
  }

  charge(bytes: number): void {
    this.check(bytes);
    this.remaining -= bytes;
  }
}

const isRawJSON = (
  JSON as JSON & {
    isRawJSON?: (value: unknown) => value is { rawJSON: string };
  }
).isRawJSON;
const needsEncoding = /["\\\u0000-\u001f\u0080-\uffff]/;

export const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
export const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** When a sink is supplied, emit only checked fragments of the native quoted representation. */
export function chargeQuoted(
  text: string,
  budget: JsonByteBudget,
  emit?: (fragment: string) => void,
): void {
  budget.charge(text.length + 2);
  if (emit && (text.length <= 4096 || 5 * text.length <= budget.remainingBytes)) {
    const encoded = JSON.stringify(text);
    budget.charge(Buffer.byteLength(encoded) - 2 - text.length);
    emit(encoded);
    return;
  }
  if (!emit && !needsEncoding.test(text)) return;
  emit?.('"');
  for (let from = 0; from < text.length;) {
    let to = Math.min(text.length, from + 4096);
    if (
      to < text.length &&
      isHighSurrogate(text.charCodeAt(to - 1)) &&
      isLowSurrogate(text.charCodeAt(to))
    )
      to--;
    const part = text.slice(from, to);
    // The UTF-16 units and quotes are reserved; only charge extra UTF-8 or escape bytes.
    if (emit || part.length === text.length || needsEncoding.test(part)) {
      const encoded = JSON.stringify(part);
      budget.charge(Buffer.byteLength(encoded) - 2 - part.length);
      emit?.(encoded.slice(1, -1));
    }
    from = to;
  }
  emit?.('"');
}

function unbox(value: unknown): unknown {
  if (!types.isBoxedPrimitive(value)) return value;
  if (types.isStringObject(value)) return String(value);
  if (types.isNumberObject(value)) return +value;
  if (types.isBooleanObject(value)) return Boolean.prototype.valueOf.call(value);
  if (types.isBigIntObject(value)) return BigInt.prototype.valueOf.call(value);
  return value;
}

export function stringifyBounded(value: unknown, budget: JsonByteBudget): string | undefined {
  return encode(value, budget, false);
}

type Snapshot = { value?: unknown; containers: WeakMap<object, object>; raw: boolean };

function retain(s: Snapshot, holder: object, key: string, root: boolean, value: unknown): void {
  if (value !== null && typeof value === 'object') {
    const copy = Array.isArray(value) ? [] : {};
    s.containers.set(value, copy);
    value = copy;
  } else if (typeof value === 'number') {
    value = Number.isFinite(value) ? value || 0 : null;
  } else if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    value = null; // Only array slots reach here; omitted object properties never reach the snapshot.
  }
  if (root) s.value = value;
  else {
    const parent = s.containers.get(holder)! as Record<string, unknown>;
    // Match JSON.parse for "__proto__" and other inherited names without invoking a setter.
    if (key in parent)
      Object.defineProperty(parent, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    else parent[key] = value;
  }
}

/** Capture the native traversal once. Strings are immutable: retain them without allocating a second wire body. */
export function snapshotJsonBounded(value: unknown, limit: number, exceeded: () => Error): unknown {
  const snapshot: Snapshot = { containers: new WeakMap(), raw: false };
  encode(value, new JsonByteBudget(limit, exceeded), true, snapshot);
  // Ordinary native JSON is already canonical. Raw numbers (e.g. 1e20) may expand after parsing.
  if (snapshot.raw || 'toJSON' in Object.prototype || 'toJSON' in Array.prototype)
    chargeJson(snapshot.value, new JsonByteBudget(limit, exceeded));
  return snapshot.value;
}

/** Measure compact or two-space native JSON without building another copy of its string payloads. */
export function chargeJson(value: unknown, budget: JsonByteBudget, indent: 0 | 2 = 0): void {
  encode(value, budget, true, undefined, indent);
}

function encode(
  value: unknown,
  budget: JsonByteBudget,
  measureOnly: boolean,
  snapshot?: Snapshot,
  indent: 0 | 2 = 0,
): string | undefined {
  const emitted = new WeakSet<object>();
  const depths = indent ? new WeakMap<object, number>() : undefined;
  let root = true;
  // The replacer charges the native serializer before it emits each property or element.
  function checkedMember(this: object, key: string, member: unknown) {
    const parentIsArray = Array.isArray(this);
    const omitted =
      member === undefined || typeof member === 'symbol' || typeof member === 'function';
    const isRoot = root;
    root = false;
    if (omitted && !parentIsArray) return member;
    const depth = depths && !isRoot ? depths.get(this)! + 1 : 0;
    if (!isRoot) {
      const first = !emitted.has(this);
      if (!first) budget.charge(1);
      if (indent) {
        budget.charge(1 + indent * depth);
        // The first emitted child also commits its parent's closing newline and indent.
        if (first) budget.charge(1 + indent * (depth - 1));
      }
      emitted.add(this);
      if (!parentIsArray) {
        chargeQuoted(key, budget);
        budget.charge(indent ? 2 : 1);
      }
    }
    if (member !== null && typeof member === 'object' && isRawJSON?.(member)) {
      const raw = member.rawJSON;
      budget.check(raw.length);
      budget.charge(Buffer.byteLength(raw));
      if (snapshot) {
        snapshot.raw = true;
        retain(snapshot, this, key, isRoot, JSON.parse(raw));
      }
      return measureOnly ? 0 : member;
    }
    const scalar = member !== null && typeof member === 'object' ? unbox(member) : member;
    if (omitted)
      budget.charge(4); // Empty array slots serialize as null.
    else if (typeof scalar === 'string') chargeQuoted(scalar, budget);
    else if (scalar && typeof scalar === 'object') {
      budget.charge(2);
      emitted.delete(scalar); // A reused object has its own comma count each time it is visited.
      depths?.set(scalar, depth);
    } else if (typeof scalar === 'number')
      budget.charge(Number.isFinite(scalar) ? String(scalar).length : 4);
    else if (scalar === null || typeof scalar === 'boolean')
      budget.charge(scalar === false ? 5 : 4);
    // The native serializer rejects bigint. Return the converted scalar so hooks never run twice.
    if (snapshot) retain(snapshot, this, key, isRoot, scalar);
    return measureOnly && typeof scalar === 'string' ? 0 : scalar;
  }
  return JSON.stringify(value, checkedMember);
}
