import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { type ModelMark, type Run, type RunEvent } from '../core/contracts.js';
import { ElapsedRunDeadline, Fault, checkAbort } from '../core/util.js';
import {
  checkpointProof,
  encodeCheckpointEvents,
  decodeCheckpointEvents,
} from './checkpoint-proof.js';
import { isWriteUnavailable } from './checkpoint.js';
import type { FileWriter, UploadGuard } from './file-writer.js';
import { isOutputEvent, type EventInput, type OutputCursor } from './output.js';
import { PendingTerminalCommit, type TerminalPublications } from './terminal-publication.js';

type Storage = {
  db: DatabaseSync;
  prepare(sql: string): StatementSync;
  fileWriter: FileWriter;
  terminalPublications: TerminalPublications;
};
type Publish = (saved: Run, events: RunEvent[]) => void;
export type ModelCommit = {
  live: Run;
  commit: (view: Run, saved: string, summary: string, events: RunEvent[], publish: Publish) => void;
};
type RecordChange = (run: Run, events: EventInput[], op: ModelCommit) => void;
type Source = {
  saved: string;
  scope: string;
  mark?: string;
  turn: number;
  phase: Run['checkpoint']['phase'];
  matches: (first?: number) => boolean;
};
export type ModelPermit = { verify: () => undefined; dispatched: () => void };
class AbsentModelCommit extends Error {}
const scopeOf = (run: Run) =>
  JSON.stringify([run.id, run.owner, run.subject ?? null, run.agentId, run.sessionId, run.digest]);
function inputOf(saved: string) {
  const run = JSON.parse(saved) as Run;
  run.updatedAt = 0;
  const mark = run.checkpoint.marks?.at(-1);
  if (mark) delete mark.dispatched;
  return JSON.stringify(run);
}
export class ModelPersistenceFailure extends Fault {
  constructor(message = 'The local model checkpoint could not be saved. Execution was stopped.') {
    super('persistence_failed', message, 500);
  }
}

/** Track only live kernel executions. A source is the last published snapshot, not the
 * mutable object used to build the next turn. No provider key or transport is retained here. */
export class ModelTurns {
  private sources = new WeakMap<Run, Source | null>();
  private sent = new WeakMap<
    Run,
    { permit: ModelPermit; receipt: string; source: Source; sent: boolean }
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
    this.sent.delete(run);
  }
  stop() {
    this.stopSignal.abort();
  }
  private detached(live: Run, boundary: 'output' | 'model' = 'model') {
    return this.store.terminalPublications.detachedRun(live.id, boundary);
  }
  remember(live: Run, view: Run, saved: string, summary: string) {
    if (!this.sources.has(live)) return;
    this.sources.set(live, {
      saved,
      scope: scopeOf(view),
      mark: view.checkpoint.marks?.at(-1)?.receipt,
      turn: view.checkpoint.turn,
      phase: view.checkpoint.phase,
      matches: checkpointProof(this.store, view, saved, summary, '[]', 'model'),
    });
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
  private guard(run: Run, signal: AbortSignal): UploadGuard {
    const check = () => {
      checkAbort(signal);
      if (run.checkpoint.deadlineAt !== undefined && Date.now() >= run.checkpoint.deadlineAt)
        throw new ElapsedRunDeadline();
      this.store.terminalPublications.requireConfirmed(run.id);
    };
    return Object.assign(check, {
      onDisconnect(notify: () => void) {
        signal.addEventListener('abort', notify, { once: true });
        return () => signal.removeEventListener('abort', notify);
      },
    });
  }
  async prepare(
    live: Run,
    mark: ModelMark,
    offeredTools: string[],
    limit: number,
    events: EventInput[],
    signal: AbortSignal,
  ): Promise<ModelPermit> {
    const source = this.sources.get(live),
      last = live.checkpoint.marks?.at(-1);
    if (
      !source ||
      source.scope !== scopeOf(live) ||
      source.phase !== 'model' ||
      source.turn !== live.checkpoint.turn ||
      source.mark !== last?.receipt ||
      !mark.receipt
    )
      throw this.detached(live);
    const next = {
      ...live,
      checkpoint: {
        ...live.checkpoint,
        offeredTools,
        marks: [...(live.checkpoint.marks ?? []), mark].slice(-limit),
      },
    };
    const guard = this.guard(live, signal);
    const proof = await this.write(live, next, source, events, { guard, signal });
    guard();
    const prepared = this.sources.get(live);
    if (!prepared || prepared.mark !== mark.receipt) throw this.detached(live);
    const ticket = {
      permit: {
        verify: (): undefined => {
          guard();
          if (ticket.verified || this.sent.get(live) !== ticket || !proof())
            throw this.detached(live);
          ticket.verified = true;
        },
        dispatched: () => {
          if (ticket.verified && this.sent.get(live) === ticket) ticket.sent = true;
        },
      },
      receipt: mark.receipt,
      source: prepared,
      sent: false,
      verified: false,
    };
    this.sent.set(live, ticket);
    return ticket.permit;
  }
  async finish(live: Run, permit: ModelPermit, events: EventInput[], project: (next: Run) => void) {
    const source = this.sources.get(live),
      ticket = this.sent.get(live);
    if (
      !source ||
      !ticket?.sent ||
      ticket.permit !== permit ||
      ticket.receipt !== source.mark ||
      source.scope !== scopeOf(live) ||
      ticket.source.turn !== source.turn ||
      source.phase !== 'model' ||
      (source !== ticket.source && inputOf(source.saved) !== inputOf(ticket.source.saved))
    )
      throw this.detached(live);
    this.sent.delete(live);
    // Append the answer to the committed conversation, not a shared, potentially mutated array.
    const next = JSON.parse(source.saved) as Run;
    project(next);
    if (
      next.checkpoint.turn !== source.turn + 1 ||
      next.checkpoint.marks?.at(-1)?.receipt !== ticket.receipt
    )
      throw this.detached(live);
    const proof = await this.write(live, next, source, events);
    if (!proof()) throw this.detached(live);
  }
  /** Native caller splits and normalized answers also close an item in a run snapshot. */
  sealOutput(live: Run, events: EventInput[], output: OutputCursor & { matches: () => boolean }) {
    const source = this.sources.get(live);
    if (!source || source.scope !== scopeOf(live)) throw this.detached(live, 'output');
    const proof = this.write(live, { ...live }, source, events, { output });
    const verify = (matches: () => boolean) => {
      if (!matches()) throw this.detached(live, 'output');
    };
    return typeof proof === 'function' ? verify(proof) : proof.then(verify);
  }
  private write(
    live: Run,
    next: Run,
    before: Source,
    events: EventInput[],
    {
      guard,
      signal,
      output,
    }: {
      guard?: UploadGuard;
      signal?: AbortSignal;
      output?: OutputCursor & { matches: () => boolean };
    } = {},
  ) {
    const store = this.store;
    const boundary = output ? 'output' : 'model';
    let witness: (() => boolean) | undefined,
      written = '',
      frozen: string | undefined,
      frozenEvents: string | undefined;
    let receipt: PendingTerminalCommit | undefined;
    const freeze = () => {
      frozen ??= JSON.stringify({ ...next, output: [] });
      frozenEvents ??= JSON.stringify(events);
    };
    const work = (): undefined => {
      if (this.sources.get(live) !== before || !before.matches() || (output && !output.matches()))
        throw this.detached(live, boundary);
      this.record(
        frozen ? JSON.parse(frozen) : next,
        frozenEvents ? JSON.parse(frozenEvents) : events,
        {
          live,
          commit: (view, saved, summary, batch, publish) => {
            const encoded = encodeCheckpointEvents(batch),
              matches = checkpointProof(
                store,
                view,
                saved,
                summary,
                encoded,
                output
                  ? {
                      output: {
                        ...output,
                        cursor: batch.findLast((e) => isOutputEvent(e.type))?.id ?? output.cursor,
                      },
                    }
                  : 'model',
              );
            if (!matches()) throw new ModelPersistenceFailure();
            witness = matches;
            written = saved;
            try {
              store.db.exec('COMMIT');
            } catch (error) {
              if (store.db.isTransaction) throw error;
              const inspect = (): 'committed' | 'absent' | 'unknown' => {
                if (store.db.isTransaction) return 'unknown';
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
              if (state === 'absent') throw new AbsentModelCommit();
              const output = JSON.stringify(view.output),
                id = live.id;
              receipt = store.terminalPublications.hold(id, boundary, inspect, () => {
                const restored = JSON.parse(saved) as Run;
                restored.output = JSON.parse(output);
                publish(restored, decodeCheckpointEvents(id, encoded));
              });
              throw receipt;
            }
            if (store.db.isTransaction) throw new ModelPersistenceFailure();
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
      if (retry && performance.now() >= until) throw new ModelPersistenceFailure();
      return guard
        ? store.fileWriter.prepare(live.owner, guard, work, { until, onWait: freeze })
        : store.fileWriter.checkpoint(live.owner, work, { onWait: freeze });
    };
    const proof = () => {
      try {
        return (
          !store.db.isTransaction &&
          !!witness?.() &&
          JSON.stringify({ ...live, output: [] }) === written
        );
      } catch {
        return false;
      }
    };
    const recover = async (error: unknown): Promise<typeof proof> => {
      for (;;) {
        if (error instanceof PendingTerminalCommit) {
          if (error !== receipt) throw error;
          freeze();
          const state = await error.settlement;
          if (state === 'committed') return proof;
          if (state === 'stopped') throw error;
        } else if (!(error instanceof AbsentModelCommit) && !isWriteUnavailable(error)) {
          if (!guard) throw this.detached(live, boundary);
          if (error instanceof Fault && error.code !== 'persistence_failed') throw error;
          throw new ModelPersistenceFailure();
        }
        guard?.();
        if (this.stopSignal.signal.aborted) throw this.detached(live, boundary);
        if (performance.now() >= until) throw new ModelPersistenceFailure();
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
