import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { type Run, type RunEvent } from '../core/contracts.js';
import { ElapsedRunDeadline, Fault, checkAbort, id, sha } from '../core/util.js';
import {
  checkpointProof,
  encodeCheckpointEvents,
  freezeCheckpointEvents,
  decodeCheckpointEvents,
  type StartCursor,
  approvalRowsMatch,
  sameParkedGeneration,
} from './checkpoint-proof.js';
import { RecheckParked, type ParkedDecisions } from './parked-decisions.js';
import { isWriteUnavailable } from './checkpoint.js';
import { runSnapshot } from './run-snapshot.js';
import type { Approval } from './approval-evidence.js';
import type { FileWriter, UploadGuard } from './file-writer.js';
import { isOutputEvent, type EventInput, type OutputCursor } from './output.js';
import {
  PendingTerminalCommit,
  type TerminalPublications,
  type CheckpointBoundary,
} from './terminal-publication.js';

type Storage = {
  db: DatabaseSync;
  prepare(sql: string): StatementSync;
  fileWriter: FileWriter;
  terminalPublications: TerminalPublications;
};
type Publish = (saved: Run, events: RunEvent[]) => void;
export type RunCheckpointCommit = {
  live: Run;
  final?: (view: Run) => EventInput;
  beforeSnapshot?: (view: Run, events: RunEvent[]) => void;
  resolveActions?: (view: Run, events: RunEvent[]) => Approval[];
  commit: (view: Run, saved: string, summary: string, events: RunEvent[], publish: Publish) => void;
};
type RecordChange = (run: Run, events: EventInput[], op: RunCheckpointCommit) => void;
export type CheckpointSource = {
  id: string;
  start?: StartCursor;
  parked?: StartCursor;
  samePark?: () => boolean;
  saved: string;
  scope: string;
  mark?: string;
  turn: number;
  phase: Run['checkpoint']['phase'];
  matches: (first?: number) => boolean;
};
export type WakeProof = (() => boolean) & { underWriter: () => boolean };
class AbsentRunCommit extends Error {}
export const runCheckpointScope = (run: Run) =>
  JSON.stringify([run.id, run.owner, run.subject ?? null, run.agentId, run.sessionId, run.digest]);
export class CheckpointPersistenceFailure extends Fault {
  constructor(message = 'The local model checkpoint could not be saved. Execution was stopped.') {
    super('persistence_failed', message, 500);
  }
}

/** Sources are published run snapshots, never mutable producer objects. */
export class RunCheckpoints {
  private sources = new WeakMap<Run, CheckpointSource | null>();
  private registrationFences = new WeakMap<
    Run,
    { boundary: 'opening' | 'suspension'; owns: () => boolean }
  >();
  private stopSignal = new AbortController();
  constructor(
    private store: Storage,
    private record: RecordChange,
  ) {}
  track(run: Run) {
    this.sources.set(run, null);
  }
  release(run: Run) {
    this.sources.delete(run);
    this.registrationFences.delete(run);
  }
  protectRegistration(run: Run, boundary: 'opening' | 'suspension', owns: () => boolean) {
    this.registrationFences.set(run, { boundary, owns });
  }
  stop() {
    this.stopSignal.abort();
  }
  detached(live: Run, boundary: CheckpointBoundary = 'model') {
    return this.store.terminalPublications.detachedRun(
      this.sources.get(live)?.id ?? live.id,
      boundary,
    );
  }
  remember(live: Run, view: Run, saved: string, summary: string) {
    if (!this.sources.has(live)) return;
    this.capture(live, view, saved, summary);
  }
  captureQueued(live: Run, saved: string, summary: string, start: StartCursor) {
    this.capture(live, live, saved, summary, start);
  }
  captureParked(live: Run, saved: string, summary: string, parked: StartCursor) {
    this.capture(live, live, saved, summary, undefined, parked);
  }
  private capture(
    live: Run,
    view: Run,
    saved: string,
    summary: string,
    start?: StartCursor,
    parked?: StartCursor,
  ) {
    this.sources.set(live, {
      id: view.id,
      start,
      parked,
      samePark:
        parked && view.status === 'requires_action'
          ? sameParkedGeneration(this.store, view, saved, summary, parked)
          : undefined,
      saved,
      scope: runCheckpointScope(view),
      mark: view.checkpoint.marks?.at(-1)?.receipt,
      turn: view.checkpoint.turn,
      phase: view.checkpoint.phase,
      matches: checkpointProof(
        this.store,
        view,
        saved,
        summary,
        '[]',
        start ? { start } : parked ? { wake: parked } : 'model',
      ),
    });
  }
  /** Check under the terminal writer lock, or before adopting a terminal row after a retry. */
  guardQueuedTerminal(live: Run) {
    const registration = this.registrationFences.get(live);
    if (registration && !registration.owns()) throw this.detached(live, registration.boundary);
    const source = this.sources.get(live);
    if (
      (source?.start || source?.parked) &&
      (source.scope !== runCheckpointScope(live) || !source.matches())
    )
      throw this.detached(live, source.start ? 'start' : 'wake');
  }
  apply(live: Run, view: Run) {
    // Orchestration owns live references to its stages. Model boundaries change only their own checkpoint fields.
    const active = live.checkpoint.orchestration;
    if (
      active &&
      active !== view.checkpoint.orchestration &&
      JSON.stringify(active) === JSON.stringify(view.checkpoint.orchestration)
    )
      view.checkpoint.orchestration = active;
    Object.assign(live, view);
  }
  guard(run: Run, signal: AbortSignal, startDeadline?: number): UploadGuard {
    const id = run.id;
    const check = () => {
      checkAbort(signal);
      const deadline = startDeadline ?? run.checkpoint.deadlineAt;
      if (deadline !== undefined && Date.now() >= deadline) throw new ElapsedRunDeadline();
      this.store.terminalPublications.requireConfirmed(id);
    };
    return Object.assign(check, {
      onDisconnect(notify: () => void) {
        signal.addEventListener('abort', notify, { once: true });
        return () => signal.removeEventListener('abort', notify);
      },
    });
  }
  startRun(
    live: Run,
    deadlineAt: number,
    signal: AbortSignal,
    final: (view: Run) => EventInput,
    beforeStart?: () => void,
  ) {
    const source = this.sources.get(live);
    if (!source?.start || live.status !== 'queued' || source.scope !== runCheckpointScope(live))
      throw this.detached(live, 'start');
    // Start from the admitted bytes, not a parked object or an in-flight producer's mutable references.
    const next = JSON.parse(source.saved) as Run;
    next.subject = live.subject;
    next.status = 'in_progress';
    next.error = null;
    delete next.checkpoint.suspension;
    next.checkpoint.deadlineAt = deadlineAt;
    // Rolled-back SQLite row IDs can be reused. Mint once per admission, not per local write retry.
    next.checkpoint.startReceipt = id('start');
    return this.write(live, next, source, [], {
      guard: this.guard(live, signal, deadlineAt),
      signal,
      startEvent: final,
      beforeStart,
    });
  }
  sourceOf(run: Run) {
    return this.sources.get(run);
  }
  wakeRun(live: Run, decisions: ParkedDecisions, signal: AbortSignal) {
    const source = this.sources.get(live),
      suspension = live.checkpoint.suspension;
    if (
      !source?.parked ||
      source.scope !== runCheckpointScope(live) ||
      live.status !== 'requires_action' ||
      suspension?.kind !== 'approval' ||
      !decisions.actions.some((a) => a.status === 'approved')
    )
      throw this.detached(live, 'wake');
    const next = JSON.parse(source.saved) as Run;
    next.subject = live.subject;
    next.status = 'queued';
    next.checkpoint.suspension!.wake = {
      receipt: id('wake'),
      event: 0,
      time: 0,
      approvalIds: decisions.actions.filter((a) => a.status === 'approved').map((a) => a.id),
      digest: sha(decisions.approved),
    };
    return this.write(
      live,
      next,
      source,
      [{ type: 'run.queued', data: { reason: 'approval_resolved' } }],
      { wake: decisions, guard: this.guard(live, signal, decisions.expires), signal },
    );
  }
  model(
    live: Run,
    next: Run,
    before: CheckpointSource,
    events: EventInput[],
    options: { guard?: UploadGuard; signal?: AbortSignal } = {},
  ) {
    return this.write(live, next, before, events, options);
  }
  /** Native caller splits and normalized answers also close an item in a run snapshot. */
  sealOutput(live: Run, events: EventInput[], output: OutputCursor & { matches: () => boolean }) {
    const source = this.sources.get(live);
    if (!source || source.scope !== runCheckpointScope(live)) throw this.detached(live, 'output');
    const proof = this.write(live, { ...live }, source, events, { output });
    const verify = (matches: () => boolean) => {
      if (!matches()) throw this.detached(live, 'output');
    };
    return typeof proof === 'function' ? verify(proof) : proof.then(verify);
  }
  private write(
    live: Run,
    next: Run,
    before: CheckpointSource,
    events: EventInput[],
    {
      guard,
      signal,
      output,
      startEvent,
      beforeStart,
      wake,
    }: {
      guard?: UploadGuard;
      signal?: AbortSignal;
      output?: OutputCursor & { matches: () => boolean };
      startEvent?: (view: Run) => EventInput;
      beforeStart?: () => void;
      wake?: ParkedDecisions;
    } = {},
  ) {
    const store = this.store;
    const boundary = wake ? 'wake' : startEvent ? 'start' : output ? 'output' : 'model';
    const failure = () =>
      new CheckpointPersistenceFailure(
        wake
          ? 'The approval wake checkpoint was not confirmed. No work was dispatched.'
          : startEvent
            ? 'The run start could not be confirmed. This admission did not dispatch work.'
            : undefined,
      );
    let witness: (() => boolean) | undefined,
      written = '',
      frozen: string | undefined,
      frozenEvents: string | undefined;
    let receipt: PendingTerminalCommit | undefined;
    const freeze = () => {
      frozen ??= runSnapshot(next);
      frozenEvents ??= JSON.stringify(events);
    };
    const work = (): undefined => {
      if (
        this.sources.get(live) !== before ||
        ((startEvent || wake) && before.scope !== runCheckpointScope(live)) ||
        (output && !output.matches())
      )
        throw this.detached(live, boundary);
      if (!before.matches()) {
        if (wake && before.samePark?.()) throw new RecheckParked();
        throw this.detached(live, boundary);
      }
      if (wake && !approvalRowsMatch(store, live, wake.all)) throw new RecheckParked();
      beforeStart?.();
      this.record(
        frozen ? JSON.parse(frozen) : next,
        frozenEvents ? JSON.parse(frozenEvents) : events,
        {
          live,
          final: startEvent,
          beforeSnapshot: wake
            ? (view, batch) => {
                const anchor = view.checkpoint.suspension!.wake!;
                anchor.event = batch[0]!.id;
                anchor.time = batch[0]!.time;
              }
            : undefined,
          commit: (view, saved, summary, batch, publish) => {
            if (
              startEvent &&
              (!before.start ||
                view.status !== 'in_progress' ||
                batch.length !== 1 ||
                batch[0]!.type !== 'response.in_progress' ||
                batch[0]!.id <= before.start.cursor)
            )
              throw failure();
            if (
              wake &&
              (!before.parked ||
                view.status !== 'queued' ||
                batch.length !== 1 ||
                batch[0]!.type !== 'run.queued' ||
                batch[0]!.data.reason !== 'approval_resolved' ||
                batch[0]!.id <= before.parked.cursor ||
                !approvalRowsMatch(store, live, wake.all))
            )
              throw failure();
            const eventRows = batch.some((event) => event.type === 'response.output_item.done')
                ? freezeCheckpointEvents(batch)
                : encodeCheckpointEvents(batch),
              matches = checkpointProof(
                store,
                view,
                saved,
                summary,
                eventRows,
                wake && before.parked
                  ? { wake: before.parked, event: batch[0]!.id, approved: wake.approved }
                  : startEvent && before.start
                    ? { start: before.start, event: batch[0]!.id }
                    : output
                      ? {
                          output: {
                            ...output,
                            cursor:
                              batch.findLast((e) => isOutputEvent(e.type))?.id ?? output.cursor,
                          },
                        }
                      : 'model',
              );
            if (!matches()) throw failure();
            witness = matches;
            written = saved;
            try {
              store.db.exec('COMMIT');
            } catch (error) {
              if (store.db.isTransaction) throw error;
              const inspect = (): 'committed' | 'absent' | 'unknown' => {
                if (
                  store.db.isTransaction ||
                  ((startEvent || wake) &&
                    (this.sources.get(live) !== before ||
                      runCheckpointScope(live) !== before.scope))
                )
                  return 'unknown';
                try {
                  if (matches()) return 'committed';
                  if (before.matches(batch[0]?.id)) return 'absent';
                } catch {
                  /* Never infer rollback from an unreadable snapshot. */
                }
                return 'unknown';
              };
              const state = inspect();
              if (state === 'committed') return;
              if (state === 'absent') throw new AbsentRunCommit();
              const output = JSON.stringify(view.output),
                id = before.id;
              receipt = store.terminalPublications.hold(id, boundary, inspect, () => {
                const restored = JSON.parse(saved) as Run;
                restored.output = JSON.parse(output);
                publish(restored, decodeCheckpointEvents(id, eventRows));
              });
              throw receipt;
            }
            if (store.db.isTransaction) throw failure();
          },
        },
      );
    };
    const until = guard
      ? performance.now() +
        Math.min(5000, Number(store.prepare('PRAGMA busy_timeout').get()!.timeout))
      : Infinity;
    const retrySignal = signal
      ? AbortSignal.any([signal, this.stopSignal.signal])
      : this.stopSignal.signal;
    let backoff = 10,
      retry = false;
    const attempt = () => {
      guard?.();
      if (this.stopSignal.signal.aborted) throw this.detached(live, boundary);
      if (retry && performance.now() >= until) throw failure();
      return guard
        ? store.fileWriter.prepare(live.owner, guard, work, { until, onWait: freeze })
        : store.fileWriter.checkpoint(live.owner, work, { onWait: freeze });
    };
    const verify = (writerOwned: boolean) => {
      try {
        return (
          store.db.isTransaction === writerOwned && !!witness?.() && runSnapshot(live) === written
        );
      } catch {
        return false;
      }
    };
    const proof: WakeProof = Object.assign(() => verify(false), {
      underWriter: () => verify(true),
    });
    const recover = async (error: unknown): Promise<typeof proof> => {
      for (;;) {
        if (error instanceof PendingTerminalCommit) {
          if (error !== receipt) throw error;
          freeze();
          const state = await error.settlement;
          if (state === 'committed') return proof;
          if (state === 'stopped') throw error;
        } else if (!(error instanceof AbsentRunCommit) && !isWriteUnavailable(error)) {
          if (
            wake &&
            (error instanceof RecheckParked ||
              (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR'))
          )
            throw error;
          if (!guard) throw this.detached(live, boundary);
          if (error instanceof Fault && error.code !== 'persistence_failed') throw error;
          throw failure();
        }
        guard?.();
        if (this.stopSignal.signal.aborted) throw this.detached(live, boundary);
        if (performance.now() >= until) throw failure();
        freeze();
        await delay(Math.min(backoff, Math.max(0, until - performance.now())), undefined, {
          signal: retrySignal,
        }).catch(() => {});
        backoff = Math.min(500, 2 * backoff);
        retry = true;
        try {
          const wait = attempt();
          if (wait) await wait;
          return proof;
        } catch (nextError) {
          error = nextError;
        }
      }
    };
    // An uncontended native item split must not retain or size-limit its following control frame.
    try {
      const wait = attempt();
      return wait ? wait.then(() => proof, recover) : proof;
    } catch (error) {
      return recover(error);
    }
  }
}
