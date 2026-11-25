import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  findPendingRelayApproval,
  installApprovalIndexes,
  pendingApprovals,
  type Approval,
} from '../src/store/approval-rows.js';

for (const size of [32, 256]) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'CREATE TABLE approvals(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,owner TEXT NOT NULL,payload TEXT NOT NULL)',
    );
    installApprovalIndexes(db);
    const insert = db.prepare('INSERT INTO approvals VALUES(?,?,?,?)');
    const ids = Array.from({ length: size }, (_, i) => `relay-${i}`);
    for (const [i, relay] of ids.entries()) {
      const row: Approval = {
        id: `call-${i}`,
        runId: 'run',
        owner: 'owner',
        stepId: `step-${i}`,
        kind: 'client_tool',
        status: 'pending',
        detail: { relay_call_id: relay, arguments: { sample: 'x'.repeat(1024) } },
        expiresAt: 0,
      };
      insert.run(row.id, row.runId, row.owner, JSON.stringify(row));
    }
    const statements = new Map<string, StatementSync>();
    const store = {
      prepare(sql: string) {
        if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
        return statements.get(sql)!;
      },
    };
    const old = (id: string) =>
      pendingApprovals(store, 'run', 'client_tool').find((a) => a.detail.relay_call_id === id);
    const current = (id: string) => findPendingRelayApproval(store, 'run', 'owner', id);
    const measures: number[][] = [[], []];
    for (let round = -2; round < 12; round++)
      for (const index of round % 2 ? [1, 0] : [0, 1]) {
        const read = index ? current : old;
        const start = performance.now();
        const result = ids.map((id) => read(id)?.detail.relay_call_id);
        const elapsed = performance.now() - start;
        assert.deepEqual(result, ids);
        if (round >= 0) measures[index]!.push(elapsed);
      }
    const p50 = (samples: number[]) => samples.sort((a, b) => a - b)[5]!;
    console.log(
      JSON.stringify({
        lookups: size,
        baseline_p50_ms: p50(measures[0]!),
        indexed_p50_ms: p50(measures[1]!),
      }),
    );
  } finally {
    db.close();
  }
}
