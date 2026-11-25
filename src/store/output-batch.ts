import type { StatementSync } from 'node:sqlite';
import { Fault } from '../core/util.js';
import type { EventInput } from './output.js';

// Power-of-two shapes bound both the prepared statement cache and SQLite's parameter count.
const statements = Array.from(
  { length: 9 },
  (_, power) =>
    'INSERT INTO events(run_id,type,time,payload,wire_json) VALUES ' +
    Array(2 ** power)
      .fill('($id,?,$time,?,1)')
      .join(','),
);
export function insertOutputBatch(
  store: { prepare(sql: string): StatementSync },
  id: string,
  time: number,
  specs: EventInput[],
) {
  const payloads = specs.map((e) => JSON.stringify(e.data));
  let last = 0;
  for (let at = 0; at < specs.length;) {
    const power = Math.min(statements.length - 1, Math.floor(Math.log2(specs.length - at))),
      n = 2 ** power;
    const values: string[] = [];
    for (let i = at; i < at + n; i++) values.push(specs[i]!.type, payloads[i]!);
    const result = store.prepare(statements[power]!).run({ id, time }, ...values);
    if (Number(result.changes) !== n)
      throw new Fault('persistence_failed', 'The output events were not all recorded.', 500);
    last = Number(result.lastInsertRowid);
    at += n;
  }
  return { last, payloads };
}
