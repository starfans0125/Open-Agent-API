import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { a2aTaskReceipt, type A2AReceiptObservation } from '../core/a2a-receipt.js';
import type { ExecutionStep, Run } from '../core/contracts.js';
import { Fault, checkAbort } from '../core/util.js';
import { isWriteUnavailable } from './checkpoint.js';
import type { FileWriter } from './file-writer.js';

type Storage = {
  db: DatabaseSync;
  fileWriter: FileWriter;
  prepare(sql: string): StatementSync;
};

/** This metadata never becomes a public progress event or step result. */
export function recordA2ATaskReceipt(
  store: Storage,
  run: Run,
  step: ExecutionStep,
  worker: string,
  observation: A2AReceiptObservation,
  signal: AbortSignal,
) {
  const started = step.startedAt;
  const epoch = run.checkpoint.startReceipt;
  const invalid = () =>
    new Fault(
      'invalid_step_checkpoint',
      'The active A2A dispatch no longer accepts this receipt.',
      409,
      true,
    );
  if (
    step.callId !== 'native' ||
    step.name !== `adapter/${observation.receipt.adapter}` ||
    !step.nodeId ||
    !Number.isSafeInteger(started) ||
    !epoch
  )
    throw invalid();
  const payload = JSON.stringify(observation.receipt);
  const guard = Object.assign(() => checkAbort(signal), {
    onDisconnect(wake: () => void) {
      signal.addEventListener('abort', wake, { once: true });
      return () => signal.removeEventListener('abort', wake);
    },
  });
  const finish = () => {
    guard();
    const current = store
      .prepare(
        `SELECT 1 FROM steps s JOIN runs r ON r.id=s.run_id
      WHERE s.id=? AND r.id=? AND r.owner=? AND r.status IN ('in_progress','requires_action')
        AND json_extract(r.payload,'$.checkpoint.startReceipt')=?
        AND json_extract(s.payload,'$.status')='running'
        AND json_extract(s.payload,'$.callId')='native'
        AND json_extract(s.payload,'$.name')=?
        AND json_extract(s.payload,'$.nodeId')=?
        AND json_extract(s.payload,'$.startedAt')=?`,
      )
      .get(step.id, run.id, run.owner, epoch, step.name, step.nodeId!, started!);
    if (!current) throw invalid();
    // A later conflicting observation can only revoke this step's receipt, never substitute a target.
    const select = store.prepare(
      'SELECT started_at,worker,payload,valid FROM a2a_task_receipts WHERE step_id=?',
    );
    const previous = select.get(step.id);
    const valid =
      !observation.invalidated &&
      (!previous ||
        (previous.valid === 1 &&
          previous.started_at === started &&
          previous.worker === worker &&
          previous.payload === payload))
        ? 1
        : 0;
    const expected = {
      started_at: previous?.started_at ?? started!,
      worker: previous?.worker ?? worker,
      payload: previous?.payload ?? payload,
      valid,
    };
    store
      .prepare(
        `INSERT INTO a2a_task_receipts(step_id,started_at,worker,payload,valid)
      VALUES(?,?,?,?,?) ON CONFLICT(step_id) DO UPDATE SET valid=excluded.valid`,
      )
      .run(step.id, started!, worker, payload, valid);
    try {
      store.db.exec('COMMIT');
    } catch (error) {
      if (store.db.isTransaction || !isWriteUnavailable(error)) throw error;
      const saved = select.get(step.id);
      if (
        !saved ||
        saved.started_at !== expected.started_at ||
        saved.worker !== expected.worker ||
        saved.payload !== expected.payload ||
        saved.valid !== expected.valid
      )
        throw error;
    }
    return undefined;
  };
  return store.fileWriter.prepare(run.owner, guard, finish, { promptProbe: true });
}

export function hasA2ATaskReceipt(store: Pick<Storage, 'prepare'>, step: ExecutionStep): boolean {
  return (
    step.callId === 'native' &&
    step.name.startsWith('adapter/') &&
    Number.isSafeInteger(step.startedAt) &&
    !!store
      .prepare('SELECT 1 FROM a2a_task_receipts WHERE step_id=? AND valid=1 AND started_at=?')
      .get(step.id, step.startedAt!)
  );
}

export function recoverableA2ATask(store: Pick<Storage, 'prepare'>, runId: string, stepId: string) {
  const unavailable = () =>
    new Fault(
      'a2a_receipt_unavailable',
      'This interrupted step has no confirmed A2A task receipt.',
      409,
    );
  const row = store
    .prepare(
      `SELECT a.worker,a.payload,json_extract(r.payload,'$.digest') AS digest,
        json_extract(s.payload,'$.nodeId') AS node_id,json_extract(s.payload,'$.name') AS step_name
      FROM a2a_task_receipts a JOIN steps s ON s.id=a.step_id JOIN runs r ON r.id=s.run_id
      WHERE s.id=? AND r.id=? AND r.status='interrupted' AND a.valid=1
        AND json_extract(s.payload,'$.status')='uncertain' AND json_extract(s.payload,'$.callId')='native'
        AND a.started_at=json_extract(s.payload,'$.startedAt')`,
    )
    .get(stepId, runId);
  if (
    !row ||
    typeof row.node_id !== 'string' ||
    typeof row.digest !== 'string' ||
    typeof row.worker !== 'string' ||
    typeof row.payload !== 'string'
  )
    throw unavailable();
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    throw unavailable();
  }
  const receipt = a2aTaskReceipt.safeParse(payload);
  if (!receipt.success || row.step_name !== `adapter/${receipt.data.adapter}`) throw unavailable();
  return { receipt: receipt.data, worker: row.worker, nodeId: row.node_id, digest: row.digest };
}
