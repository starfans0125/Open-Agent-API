import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

const memory = () => {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers };
};
type Memory = ReturnType<typeof memory>;
const fields = ['rss', 'heapUsed', 'external', 'arrayBuffers'] as const;
const delta = (end: Memory, start: Memory) =>
  Object.fromEntries(fields.map((field) => [field, end[field] - start[field]]));

/** Local fixture instrumentation only; production calls are not patched. */
export function profileSseMemory(runs: ReadonlySet<string>) {
  const gc = global.gc;
  assert.ok(gc, 'Run the benchmark with node --expose-gc for --profile-memory');
  gc();
  const baseline = memory();
  const peak = { ...baseline };
  const stagePeaks = new Map<string, Memory>();
  const sample = (stage?: string) => {
    const current = memory();
    for (const field of fields) peak[field] = Math.max(peak[field], current[field]);
    if (stage) {
      const previous = stagePeaks.get(stage) ?? { ...baseline };
      for (const field of fields) previous[field] = Math.max(previous[field], current[field]);
      stagePeaks.set(stage, previous);
    }
  };
  const timer = setInterval(() => sample(), 10);
  const stringify = JSON.stringify;
  const from = Buffer.from;
  let stringifyMs = 0;
  let serializedEvents = 0;
  let fullFrameBufferMs = 0;
  let fullFrameBufferBytes = 0;
  let writeCalls = 0;
  let writeMs = 0;
  JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
    if (
      !value ||
      typeof value !== 'object' ||
      !('runId' in value) ||
      typeof value.runId !== 'string' ||
      !runs.has(value.runId)
    )
      return Reflect.apply(stringify, JSON, [value, ...rest]);
    const at = performance.now();
    const result = Reflect.apply(stringify, JSON, [value, ...rest]);
    stringifyMs += performance.now() - at;
    serializedEvents++;
    if (typeof result === 'string' && result.length >= 128 * 1024) sample('serialized_frame');
    return result;
  }) as typeof JSON.stringify;
  Buffer.from = ((value: unknown, ...rest: unknown[]) => {
    if (typeof value !== 'string' || value.length < 128 * 1024 || !value.startsWith('id: '))
      return Reflect.apply(from, Buffer, [value, ...rest]);
    const at = performance.now();
    const result = Reflect.apply(from, Buffer, [value, ...rest]);
    fullFrameBufferMs += performance.now() - at;
    fullFrameBufferBytes += result.byteLength;
    sample('encoded_buffer');
    return result;
  }) as typeof Buffer.from;
  const dispose = () => {
    clearInterval(timer);
    JSON.stringify = stringify;
    Buffer.from = from;
  };
  return {
    observeReplayPlan() {
      sample('history_plan');
    },
    observeHistory() {
      sample('history_page');
    },
    observeWrite(ms: number) {
      writeCalls++;
      writeMs += ms;
    },
    finish() {
      sample();
      dispose();
      gc();
      return {
        sampled_peak_delta_bytes: delta(peak, baseline),
        phase_sampled_peak_delta_bytes: Object.fromEntries(
          [...stagePeaks].map(([phase, value]) => [phase, delta(value, baseline)]),
        ),
        paused_after_gc_delta_bytes: delta(memory(), baseline),
        encoding: {
          serialized_events: serializedEvents,
          stringify_ms: stringifyMs,
          full_frame_buffer_ms: fullFrameBufferMs,
          full_frame_buffer_bytes: fullFrameBufferBytes,
          write_calls: writeCalls,
          write_ms: writeMs,
        },
      };
    },
    dispose,
  };
}
