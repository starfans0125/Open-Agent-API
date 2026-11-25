import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import type { RunEvent } from '../src/core/contracts.js';
import { AGENT_LIMITS } from '../src/core/limits.js';
import { sha } from '../src/core/util.js';
import { makeBundle } from '../src/lang/bundle.js';
import { outputPage, textPrefix } from '../src/store/inspection.js';
import { agent, FixtureModel, setup, token } from '../test/helpers.js';

const { values } = parseArgs({
  options: {
    chars: { type: 'string', default: '990000' },
    'chunk-chars': { type: 'string', default: '512' },
    trials: { type: 'string', default: '3' },
    'profile-pagination': { type: 'boolean' },
  },
});
const limit = (v: string | undefined, min: number, max: number) => {
  const n = Number(v);
  assert.ok(
    Number.isSafeInteger(n) && n >= min && n <= max,
    `Expected an integer in [${min}, ${max}]`,
  );
  return n;
};
const chars = limit(values.chars, 1, AGENT_LIMITS.outputTextChars);
const chunkChars = limit(values['chunk-chars'], 32, 16_384);
const trials = limit(values.trials, 1, 10);
const pattern = 'x\u4e2d\u6587\u{1f600}\n"\\\u0001';
const text =
  pattern.repeat(Math.floor(chars / pattern.length)) + 'x'.repeat(chars % pattern.length);
const expected = sha(text);
const chunkCount = Math.ceil(chars / chunkChars);
const pageBytes = 8000;

function profilePagination(run: Parameters<typeof outputPage>[0], parts: string[]) {
  const content = run.output[0]!.text;
  let offset = 0;
  const suffixes = parts.map((part) => {
    const suffix = content.slice(offset);
    offset += part.length;
    return suffix;
  });
  const prefix = () =>
    suffixes.reduce((size, suffix) => size + textPrefix(suffix, pageBytes).length, 0);
  const walk = () => {
    let cursor: string | undefined;
    let count = 0;
    let size = 0;
    for (;;) {
      const page = outputPage(run, cursor, pageBytes);
      size += page.text.length;
      if (page.done) return size;
      assert.ok(count++ < parts.length && page.next_cursor !== null && page.next_cursor !== cursor);
      cursor = page.next_cursor;
    }
  };
  const measure = (run: () => number) => {
    const samples = 24;
    for (let i = 0; i < 3; i++) assert.equal(run(), chars);
    const start = performance.now();
    for (let i = 0; i < samples; i++) assert.equal(run(), chars);
    return (performance.now() - start) / samples;
  };
  assert.equal(sha(suffixes.map((suffix) => textPrefix(suffix, pageBytes)).join('')), expected);
  return { in_process_ms: measure(walk), prefix_ms: measure(prefix) };
}

async function trial() {
  const driver = new FixtureModel();
  driver.call = async (_agent, _messages, _signal, emit) => {
    driver.calls++;
    for (let offset = 0; offset < chars; offset += chunkChars)
      emit(text.slice(offset, offset + chunkChars));
    return {
      text,
      calls: [],
      finish: 'stop',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    };
  };
  const s = await setup(driver);
  const db = s.store.db;
  const exec = db.exec.bind(db);
  const phases: Record<string, { count: number; total_ms: number; max_ms: number }> = {};
  let started: number | undefined;
  let phase: string | undefined;
  try {
    const model = 'agent/large-output-bench';
    s.store.publish('owner', makeBundle(agent({ id: model })));
    db.function('sample_large_output', (kind) => {
      if (started !== undefined && (kind !== 'text' || phase === undefined)) phase = String(kind);
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER sample_large_output AFTER INSERT ON events
      WHEN NEW.type IN ('response.output_item.added','response.output_text.delta',
        'response.output_item.done','response.completed') BEGIN
      SELECT sample_large_output(CASE NEW.type WHEN 'response.output_item.added' THEN 'opening'
        WHEN 'response.output_text.delta' THEN 'text' WHEN 'response.output_item.done' THEN 'seal'
        ELSE 'terminal' END); END`);
    db.exec = (sql) => {
      exec(sql);
      if (sql === 'BEGIN IMMEDIATE') {
        started = performance.now();
        phase = undefined;
      } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        if (sql === 'COMMIT' && started !== undefined && phase !== undefined) {
          const elapsed = performance.now() - started;
          const stats = (phases[phase] ??= { count: 0, total_ms: 0, max_ms: 0 });
          stats.count++;
          stats.total_ms += elapsed;
          stats.max_ms = Math.max(stats.max_ms, elapsed);
        }
        started = undefined;
        phase = undefined;
      }
    };
    const begin = performance.now();
    const response = await s.request('POST', '/v1/responses', { model, input: 'fixture' });
    const generationMs = performance.now() - begin;
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.status, 'completed');
    assert.equal(sha(body.output[0].content[0].text), expected);
    assert.equal(driver.calls, 1);
    const run = String(body.id);

    let cursor: string | null = null;
    const parts: string[] = [];
    const firstPage = performance.now();
    for (let i = 0; i <= 512; i++) {
      const page = await s.request(
        'GET',
        `/v1/runs/${run}/output?max_bytes=${pageBytes}${cursor === null ? '' : '&cursor=' + cursor}`,
      );
      assert.equal(page.statusCode, 200);
      const result = page.json();
      assert.ok(Buffer.byteLength(JSON.stringify(result.text)) <= pageBytes);
      assert.ok(result.done || (result.next_cursor && result.next_cursor !== cursor));
      parts.push(result.text);
      if (result.done) break;
      cursor = result.next_cursor;
    }
    const paginationMs = performance.now() - firstPage;
    assert.equal(sha(parts.join('')), expected);

    const halfway = Math.floor(chunkCount / 2);
    const after = halfway
      ? Number(
          db
            .prepare(
              "SELECT id FROM events WHERE run_id=? AND type='response.output_text.delta' ORDER BY id LIMIT 1 OFFSET ?",
            )
            .get(run, halfway - 1)!.id,
        )
      : 0;
    const address = await s.listen();
    const replayStart = performance.now();
    const resumed = await fetch(`${address}/v1/runs/${run}/events`, {
      headers: { authorization: 'Bearer ' + token, 'last-event-id': String(after) },
      signal: AbortSignal.timeout(25000),
    });
    assert.equal(resumed.status, 200);
    const wire = await resumed.text();
    const replayMs = performance.now() - replayStart;
    let last = after;
    const suffix: string[] = [];
    let terminal: RunEvent | undefined;
    for (const line of wire.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const event = JSON.parse(line.slice(6)) as RunEvent;
      assert.ok(event.id > last);
      last = event.id;
      if (event.type === 'response.output_text.delta') suffix.push(String(event.data.delta));
      if (event.type === 'response.completed') terminal = event;
    }
    assert.equal(suffix.length, chunkCount - halfway);
    assert.equal(sha(suffix.join('')), sha(text.slice(halfway * chunkChars)));
    assert.ok(terminal);
    assert.equal(last, terminal.id);
    const final = terminal.data.response as { output: { content: { text: string }[] }[] };
    assert.equal(sha(final.output[0]!.content[0]!.text), expected);
    return {
      generation_ms: generationMs,
      writer: phases,
      pagination: {
        pages: parts.length,
        ms: paginationMs,
        ...(values['profile-pagination']
          ? profilePagination(s.store.runOutput(run, 'owner'), parts)
          : {}),
      },
      replay: { remaining_chunks: suffix.length, bytes: Buffer.byteLength(wire), ms: replayMs },
    };
  } finally {
    db.exec = exec;
    await s.cleanup();
  }
}

const samples = [];
for (let i = 0; i < trials; i++) samples.push(await trial());
console.log(JSON.stringify({ chars, chunk_chars: chunkChars, samples }));
