/**
 * Queue wait estimation by slot simulation.
 *
 * The earlier estimate was `(rank - free + 1) × median(all recent runs) ÷ slots`: it ignored how
 * long running work has already run and treated every agent alike. Here each execution slot gets
 * a "free at" time: running work frees its slot after its expected *residual* time (empirical mean
 * residual life: given it has run `elapsed`, how much longer did comparable runs take?), and every
 * run queued ahead takes the earliest free slot for its own agent's typical occupancy. The target
 * starts when it pops the earliest slot. The simulation uses a heap and caps its detailed horizon.
 *
 * Pure and deterministic: callers pass duration samples; nothing here reads clocks or storage.
 */

/** Recent slot-occupancy durations (ms) of one agent, any order. */
export type Sample = readonly number[];

export type EstimateInput = {
  slots: number;
  /** Work currently holding a slot: its agent's sample and how long it has held the slot. */
  active: readonly { sample: Sample; elapsed: number }[];
  /** Runs queued ahead of the target, in queue order: each one's agent sample. */
  ahead: readonly Sample[];
};

/** Lower bound for an overdue run's residual: it is late, so expect it soon but not instantly. */
const OVERDUE_FLOOR_MS = 250;
/** Beyond this many runs ahead the remainder is extrapolated instead of simulated one by one. */
const SIMULATE_LIMIT = 1024;
const MAX_DURATION_BUCKETS = 4096;
const RADIX_BINS = 1 << 16;

const validDuration = (d: number) => Number.isFinite(d) && d >= 0;
const sorted = (sample: Sample) => [...sample].filter(validDuration).sort((a, b) => a - b);

export function median(sample: Sample): number | null {
  const s = sorted(sample);
  return s.length ? s[(s.length - 1) >> 1]! : null;
}

/** Expected remaining time of a run that has already held its slot for `elapsed` ms. */
export function residual(sample: Sample, elapsed: number): number | null {
  const s = sorted(sample);
  if (!s.length) return null;
  let sum = 0;
  let longer = 0;
  for (const d of s)
    if (d > elapsed) {
      sum += d - elapsed;
      longer++;
    }
  if (longer) return sum / longer;
  return Math.max(OVERDUE_FLOOR_MS, s[(s.length - 1) >> 1]! * 0.25);
}

/** Select an exact rank with bounded scratch space when distinct durations are numerous. */
function radixMedian(groups: ReadonlyMap<Sample, number>, rank: number): number {
  const bins = new Float64Array(RADIX_BINS);
  const bits = new DataView(new ArrayBuffer(8));
  let high = 0;
  let low = 0;
  // The bit order of non-negative finite doubles is numeric order. Narrow the
  // winning prefix by 16 bits per scan; normalize -0 to the same bucket as 0.
  for (let pass = 0; pass < 4; pass++) {
    bins.fill(0);
    for (const [sample, weight] of groups) {
      for (const duration of sample) {
        if (!validDuration(duration)) continue;
        bits.setFloat64(0, duration === 0 ? 0 : duration);
        const h = bits.getUint32(0);
        if (pass === 1 && h >>> 16 !== high) continue;
        if (pass >= 2 && h !== high) continue;
        const word = pass < 2 ? h : bits.getUint32(4);
        if (pass === 3 && word >>> 16 !== low) continue;
        const bucket = pass % 2 === 0 ? word >>> 16 : word & (RADIX_BINS - 1);
        bins[bucket] = bins[bucket]! + weight;
      }
    }
    let bucket = 0;
    while (rank >= bins[bucket]!) rank -= bins[bucket++]!;
    if (pass < 2) high = ((high << 16) | bucket) >>> 0;
    else low = ((low << 16) | bucket) >>> 0;
  }
  bits.setUint32(0, high);
  bits.setUint32(4, low);
  return bits.getFloat64(0);
}

function fallbackMedian(input: EstimateInput): number | null {
  const groups = new Map<Sample, number>();
  const add = (sample: Sample) => {
    if (sample.length) groups.set(sample, (groups.get(sample) ?? 0) + 1);
  };
  for (const { sample } of input.active) add(sample);
  for (const sample of input.ahead) add(sample);
  let buckets: Map<number, number> | undefined = new Map();
  let count = 0;
  for (const [sample, weight] of groups) {
    for (const duration of sample) {
      if (!validDuration(duration)) continue;
      count += weight;
      if (!buckets) continue;
      buckets.set(duration, (buckets.get(duration) ?? 0) + weight);
      if (buckets.size > MAX_DURATION_BUCKETS) buckets = undefined;
    }
  }
  if (!count) return null;
  let rank = Math.floor((count - 1) / 2);
  if (!buckets) return radixMedian(groups, rank);
  for (const duration of [...buckets.keys()].sort((a, b) => a - b)) {
    rank -= buckets.get(duration)!;
    if (rank < 0) return duration;
  }
  return null;
}

/** Binary min-heap of slot "free at" times. */
class Slots {
  private readonly heap: number[] = [];
  push(value: number): void {
    const h = this.heap;
    h.push(value);
    let i = h.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (h[parent]! <= h[i]!) break;
      [h[parent], h[i]] = [h[i]!, h[parent]!];
      i = parent;
    }
  }
  pop(): number {
    const h = this.heap;
    const top = h[0]!;
    const last = h.pop()!;
    if (h.length) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && h[l]! < h[m]!) m = l;
        if (r < h.length && h[r]! < h[m]!) m = r;
        if (m === i) break;
        [h[m], h[i]] = [h[i]!, h[m]!];
        i = m;
      }
    }
    return top;
  }
}

/**
 * Milliseconds until the target run gets a slot, or null without any duration evidence.
 * A run whose agent has no sample borrows the median of all known samples.
 */
export function estimateStart(input: EstimateInput): number | null {
  const slots = Math.max(1, Math.floor(input.slots));
  // A free slot nobody ahead will take: the target starts now, whatever the evidence.
  if (input.ahead.length < slots - Math.min(slots, input.active.length)) return 0;
  let fallback: number | null | undefined;
  const globalMedian = () => {
    if (fallback === undefined) fallback = fallbackMedian(input);
    return fallback;
  };
  const free = new Slots();
  const holding = input.active.slice(0, slots);
  for (const run of holding) {
    let left = residual(run.sample, run.elapsed);
    if (left === null) {
      const duration = globalMedian();
      if (duration === null) return null;
      left = residual([duration], run.elapsed);
    }
    if (left === null) return null;
    free.push(left);
  }
  for (let i = holding.length; i < slots; i++) free.push(0);
  const simulated = Math.min(input.ahead.length, SIMULATE_LIMIT);
  const medians = new Map<Sample, number | null>();
  for (let i = 0; i < simulated; i++) {
    const sample = input.ahead[i]!;
    let typical = medians.get(sample);
    if (typical === undefined) medians.set(sample, (typical = median(sample)));
    const duration = typical ?? globalMedian();
    if (duration === null) return null;
    free.push(free.pop() + duration);
  }
  let start = free.pop();
  const rest = input.ahead.length - simulated;
  if (rest > 0) {
    const duration = globalMedian();
    if (duration === null) return null;
    start += (rest * duration) / slots;
  }
  return Math.max(0, Math.round(start));
}
