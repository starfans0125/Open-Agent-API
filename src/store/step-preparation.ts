import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type ExecutionStep, type Run, type RunEvent } from '../core/contracts.js';
import {
  Fault,
  canonical,
  checkAbort,
  ElapsedRunDeadline,
  StepCheckpointFailure,
} from '../core/util.js';
import { encodeCheckpointEvents } from './checkpoint-proof.js';
import type { FileWriter, UploadGuard } from './file-writer.js';
import type { EventInput } from './output.js';
import {
  hasUnconfirmedSteps,
  retainRefusedStep,
  UnconfirmedStepCommit,
  writeStepRow,
} from './step-commit.js';

export type StepChange = { step: ExecutionStep; event?: EventInput };
/** Trusted kernel checks installed during preparation and called again at the actual handoff. */
export type DispatchFence = {
  nodeId: string;
  check: () => void;
  verifyAtHandoff: (proof: () => undefined) => void;
};
type Storage = {
  db: DatabaseSync;
  fileWriter: FileWriter;
  prepare(sql: string): StatementSync;
  terminalPublications: { requireConfirmed(id: string): void };
};
type Hooks = {
  insert: (runId: string, event: EventInput) => RunEvent;
  publish: (runId: string, events: RunEvent[]) => void;
  invalidate: (runId: string) => void;
};
export class DispatchStateConflict extends Fault {
  constructor() {
    super(
      'invalid_step_checkpoint',
      'The stored run or step no longer permits this dispatch.',
      409,
      true,
    );
  }
}
/** The executor was not called. A compensating failure may only replace our previous or proposed row. */
export class UnprovedDispatch extends StepCheckpointFailure {
  constructor(
    readonly accepts: (id: string, stored: ExecutionStep | undefined) => boolean,
    readonly owns: () => boolean,
  ) {
    super('Could not confirm the dispatch checkpoint. This attempt did not send work.');
  }
}
export function validateFailureTarget(run: Run, step: ExecutionStep, event: EventInput) {
  if (
    step.runId !== run.id ||
    !['failed', 'uncertain'].includes(step.status) ||
    event.type !== 'tool.failed' ||
    event.data.step_id !== step.id
  )
    throw new Fault(
      'invalid_step_checkpoint',
      'A tool failure must identify its own run and step.',
      409,
    );
}
export function checkFailedStep(
  run: Run,
  step: ExecutionStep,
  saved: ExecutionStep | undefined,
  preparation?: UnprovedDispatch,
) {
  if (preparation && !preparation.owns()) {
    retainRefusedStep(run, step, preparation.owns);
    throw new UnconfirmedStepCommit();
  }
  if (
    saved?.status === 'completed' ||
    saved?.status === 'uncertain' ||
    (saved &&
      (saved.runId !== step.runId ||
        saved.id !== step.id ||
        saved.name !== step.name ||
        saved.callId !== step.callId ||
        saved.effect !== step.effect)) ||
    (preparation && !preparation.accepts(step.id, saved))
  ) {
    if (preparation)
      retainRefusedStep(run, step, preparation.owns, (s) => preparation.accepts(step.id, s));
    throw new UnconfirmedStepCommit();
  }
}
const scope = `SELECT 1 FROM runs r WHERE r.id=$run AND r.owner=$owner AND r.subject=$subject AND r.agent_id=$agent
  AND r.session_id=$session AND json_extract(r.payload,'$.digest')=$digest AND r.status IN ('in_progress','requires_action')
  AND json_extract(r.payload,'$.checkpoint.turn')=$turn AND json_extract(r.payload,'$.checkpoint.phase')=$phase`;
const eventProof = `
  AND NOT EXISTS(SELECT 1 FROM json_each($events) j WHERE NOT EXISTS(
    SELECT 1 FROM events e WHERE e.id=json_extract(j.value,'$[0]') AND e.run_id=r.id AND e.type=json_extract(j.value,'$[1]')
    AND e.time=json_extract(j.value,'$[2]') AND e.payload=json_extract(j.value,'$[3]')))`;
const singleProof =
  scope +
  ' AND EXISTS(SELECT 1 FROM steps s WHERE s.id=$step AND s.run_id=r.id AND s.payload=$payload)' +
  eventProof;
const batchProof =
  scope +
  ` AND NOT EXISTS(SELECT 1 FROM json_each($steps) j WHERE NOT EXISTS(
    SELECT 1 FROM steps s WHERE s.id=json_extract(j.value,'$[0]') AND s.run_id=r.id AND s.payload=json_extract(j.value,'$[1]')))` +
  eventProof;

function checkChange(runId: string, { step, event }: StepChange, fence?: DispatchFence) {
  const valid =
    step.status === 'pending'
      ? !event || event.type === 'tool.queued'
      : step.status === 'running'
        ? fence?.nodeId === step.nodeId &&
          !!fence &&
          (event
            ? event.type === 'tool.started' && event.data.node_id === step.nodeId
            : step.callId === 'native')
        : step.status === 'completed' && event?.type === 'tool.cached';
  if (
    !valid ||
    (fence && step.status !== 'running') ||
    step.runId !== runId ||
    (event && event.data.step_id !== step.id)
  )
    throw new DispatchStateConflict();
}
function checkPrior(
  step: ExecutionStep,
  prior: ExecutionStep | undefined,
  retryRead: boolean,
  nativeFallback: () => boolean,
) {
  if (!prior) {
    if (step.status === 'running') throw new DispatchStateConflict();
    return;
  }
  if (prior.runId !== step.runId || prior.id !== step.id) throw new DispatchStateConflict();
  // A native agent fallback may replace an unstarted native preparation, never a dispatched job.
  if (
    prior.callId === 'native' &&
    step.callId === 'native' &&
    prior.status === 'pending' &&
    step.status === 'pending' &&
    prior.startedAt === undefined &&
    !prior.nodeId &&
    nativeFallback()
  )
    return;
  if (
    prior.name !== step.name ||
    prior.callId !== step.callId ||
    prior.effect !== step.effect ||
    canonical(prior.arguments) !== canonical(step.arguments) ||
    (!['pending', 'failed'].includes(prior.status) &&
      !(
        retryRead &&
        step.status === 'pending' &&
        prior.status === 'running' &&
        prior.effect === 'read'
      )) ||
    (step.status === 'running' && prior.status !== 'pending')
  )
    throw new DispatchStateConflict();
}

/** Queue and start receipts share the writer, but are not completed effects. Never send a
 * job on an unreadable acknowledgement, even if its proposed step ID is present. */
export function prepareDispatchSteps(
  store: Storage,
  run: Run,
  items: readonly StepChange[],
  signal: AbortSignal,
  hooks: Hooks,
  fence?: DispatchFence,
  retryFrom?: string,
): void | Promise<void> {
  const check = () => {
    checkAbort(signal);
    if (run.checkpoint.deadlineAt !== undefined && Date.now() >= run.checkpoint.deadlineAt)
      throw new ElapsedRunDeadline();
    fence?.check();
    store.terminalPublications.requireConfirmed(run.id);
    if (hasUnconfirmedSteps(run)) throw new UnconfirmedStepCommit();
  };
  check();
  if (!items.length) return;
  const facts = {
    run: run.id,
    owner: run.owner,
    subject: run.subject ?? LEGACY_SUBJECT,
    agent: run.agentId,
    session: run.sessionId,
    digest: run.digest,
    turn: run.checkpoint.turn,
    phase: run.checkpoint.phase,
  };
  const ids = items.map((i) => i.step.id);
  if (new Set(ids).size !== ids.length || (fence && items.length !== 1))
    throw new DispatchStateConflict();
  const writes = items.map((item) => {
    checkChange(run.id, item, fence);
    return {
      id: item.step.id,
      payload: JSON.stringify(item.step),
      event: item.event && { type: item.event.type, data: JSON.stringify(item.event.data) },
    };
  });
  const nativeFallback = () =>
    Boolean(run.metadata['oaa.fallback_from']) &&
    writes.length === 1 &&
    (writes[0]!.id === 'native_' + facts.run ||
      writes[0]!.id.startsWith('native_' + facts.run + '_')) &&
    !!store
      .prepare(
        `SELECT 1 FROM events WHERE run_id=? AND type='run.queued'
      AND json_extract(payload,'$.reason')='agent_fallback' AND json_extract(payload,'$.to')=? LIMIT 1`,
      )
      .get(facts.run, facts.agent);
  const owns = () => !!store.prepare(scope).get(facts);
  const conflict = (registered = false) => {
    hooks.invalidate(facts.run);
    for (const entry of writes)
      retainRefusedStep(
        run,
        JSON.parse(entry.payload),
        owns,
        registered ? (s) => JSON.stringify(s) === entry.payload : undefined,
      );
    return new DispatchStateConflict();
  };
  const guard: UploadGuard = Object.assign(check, {
    onDisconnect(notify: () => void) {
      signal.addEventListener('abort', notify, { once: true });
      return () => signal.removeEventListener('abort', notify);
    },
  });
  return store.fileWriter.prepare(run.owner, guard, () => {
    if (!owns()) throw conflict();
    const prior = new Map(
      store
        .prepare('SELECT id,run_id,payload FROM steps WHERE id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(ids))
        .map((r) => [String(r.id), r]),
    );
    const events: RunEvent[] = [];
    let nativeStamp: number | undefined;
    for (const w of writes) {
      const row = prior.get(w.id),
        value = JSON.parse(w.payload) as ExecutionStep;
      if (row && row.run_id !== facts.run) throw conflict();
      try {
        checkPrior(
          value,
          row ? JSON.parse(String(row.payload)) : undefined,
          !!retryFrom && row?.payload === retryFrom,
          nativeFallback,
        );
      } catch (error) {
        if (error instanceof DispatchStateConflict) throw conflict();
        throw error;
      }
      if (
        fence &&
        writes.length === 1 &&
        value.status === 'running' &&
        value.callId === 'native' &&
        value.startedAt !== undefined
      ) {
        value.startedAt = nativeStamp = Date.now();
        w.payload = JSON.stringify(value);
      }
      writeStepRow(store, value, w.payload);
      if (w.event)
        events.push(
          hooks.insert(facts.run, { type: w.event.type, data: JSON.parse(w.event.data) }),
        );
    }
    const expected: Record<string, string | number> = {
      ...facts,
      events: encodeCheckpointEvents(events),
    };
    if (writes.length === 1) {
      expected.step = writes[0]!.id;
      expected.payload = writes[0]!.payload;
    } else expected.steps = JSON.stringify(writes.map((w) => [w.id, w.payload]));
    const matches = () =>
      !!store.prepare(writes.length === 1 ? singleProof : batchProof).get(expected);
    const unproved = () => {
      hooks.invalidate(facts.run);
      return new UnprovedDispatch((id, stored) => {
        const intended = writes.find((w) => w.id === id);
        if (!intended) return false;
        if (!stored) return !prior.has(id);
        const payload = JSON.stringify(stored);
        return payload === intended.payload || payload === prior.get(id)?.payload;
      }, owns);
    };
    if (!matches())
      throw new Fault(
        'persistence_failed',
        'The step preparation was incomplete. No work was sent.',
        500,
      );
    try {
      store.db.exec('COMMIT');
    } catch (error) {
      if (store.db.isTransaction) throw error;
      let confirmed = false;
      try {
        confirmed = matches();
      } catch {
        /* Unreadable is not permission to dispatch. */
      }
      if (!confirmed) throw unproved();
    }
    if (store.db.isTransaction)
      throw new Fault('persistence_failed', 'The dispatch checkpoint is still open.', 500);
    if (nativeStamp !== undefined) items[0]!.step.startedAt = nativeStamp;
    fence?.verifyAtHandoff(() => {
      check();
      let same = false;
      try {
        same = items.every((item, n) => JSON.stringify(item.step) === writes[n]!.payload);
      } catch {
        /* Not the registered input. */
      }
      if (store.db.isTransaction || !same) throw conflict(true);
      let confirmed = false;
      try {
        confirmed = matches();
      } catch {
        throw unproved();
      }
      if (!confirmed) throw conflict(true);
    });
    if (events.length) hooks.publish(facts.run, events);
    check();
  });
}

/** Synchronous legacy/terminal callers do not enter the cancellable pre-dispatch queue. */
export function batchStepRows(store: Storage, items: StepChange[], hooks: Hooks) {
  if (!items.length) return;
  const runId = items[0]!.step.runId;
  if (items.some((i) => i.step.runId !== runId))
    throw new Fault('step_scope_mismatch', 'A step batch must belong to one run.', 403);
  store.terminalPublications.requireConfirmed(runId);
  const events: RunEvent[] = [];
  store.db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of items) {
      writeStepRow(store, item.step);
      if (item.event) events.push(hooks.insert(runId, item.event));
    }
    store.db.exec('COMMIT');
  } catch (error) {
    if (store.db.isTransaction) store.db.exec('ROLLBACK');
    throw error;
  }
  if (events.length) hooks.publish(runId, events);
}
