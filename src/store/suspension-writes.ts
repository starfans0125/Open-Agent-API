import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { LEGACY_SUBJECT, type ExecutionStep, type Run } from '../core/contracts.js';
import { ElapsedRunDeadline, Fault, checkAbort, id } from '../core/util.js';
import { commitAction, runActionScope } from './action-writes.js';
import {
  confirmedApproval,
  decodedApproval,
  sealOpening,
  type Approval,
} from './approval-evidence.js';
import {
  checkpointProof,
  decodeCheckpointEvents,
  encodeCheckpointEvents,
  sameParkedGeneration,
  registrationRowsMatch,
} from './checkpoint-proof.js';
import { isWriteUnavailable } from './checkpoint.js';
import type { FileWriter } from './file-writer.js';
import type { EventInput } from './output.js';
import { parkedDecisions } from './parked-decisions.js';
import type { RunCheckpointCommit, RunCheckpoints } from './run-checkpoints.js';
import { registrationSteps, sealSuspension } from './suspension-evidence.js';
import {
  afterRegistration,
  isActionBoundary,
  PendingTerminalCommit,
  type TerminalPublications,
} from './terminal-publication.js';

type Store = {
  db: DatabaseSync;
  prepare(sql: string): StatementSync;
  fileWriter: FileWriter;
  terminalPublications: TerminalPublications;
  runCheckpoints: RunCheckpoints;
};
type RecordChange = (run: Run, events: EventInput[], op: RunCheckpointCommit) => void;
type Wait = Pick<NonNullable<Run['checkpoint']['suspension']>, 'kind' | 'approvalIds'>;
type Intent = { opening: Approval; step?: ExecutionStep } | { suspension: Wait };
class AbsentRegistration extends Error {}
const epoch = (r: Run) =>
  JSON.stringify([
    runActionScope(r),
    r.route,
    r.checkpoint.startReceipt,
    r.checkpoint.turn,
    r.checkpoint.phase,
    r.checkpoint.deadlineAt,
  ]);
const failed = () =>
  new Fault(
    'persistence_failed',
    'The scheduling checkpoint was not committed. No new work was dispatched.',
    500,
  );
function capture(s: Store, live: Run, boundary: 'opening' | 'suspension') {
  const row = s
    .prepare(
      `SELECT r.status,r.payload,m.payload AS summary,CAST(r.rowid AS TEXT) AS ordinal,
    coalesce((SELECT max(id) FROM events WHERE run_id=r.id),0) AS cursor
    FROM runs r JOIN run_summaries m ON m.run_id=r.id AND m.owner=r.owner AND m.subject=r.subject AND m.agent_id=r.agent_id AND m.status=r.status AND m.ordinal=r.rowid
    WHERE r.id=? AND r.owner=? AND r.subject=? AND r.agent_id=? AND r.session_id=?`,
    )
    .get(live.id, live.owner, live.subject ?? LEGACY_SUBJECT, live.agentId, live.sessionId);
  if (!row) throw s.terminalPublications.detachedRun(live.id, boundary);
  const saved = String(row.payload),
    view = JSON.parse(saved) as Run;
  view.subject ??= live.subject ?? LEGACY_SUBJECT;
  if (view.status !== row.status || epoch(view) !== epoch(live))
    throw s.terminalPublications.detachedRun(live.id, boundary);
  return {
    view,
    saved,
    summary: String(row.summary),
    origin: { ordinal: String(row.ordinal), cursor: Number(row.cursor) },
  };
}
/** Decisions and caller returns can refresh these three fields, but cannot change the executor's program or ownership. */
function ownsSource(s: Store, known: string | undefined, saved: string) {
  return (
    !known ||
    known === saved ||
    !!s
      .prepare(
        `SELECT 1 WHERE
    json_remove($old,'$.updatedAt','$.checkpoint.bridge.delivered','$.checkpoint.toolChoice')=json_remove($now,'$.updatedAt','$.checkpoint.bridge.delivered','$.checkpoint.toolChoice')
    AND (json_extract($old,'$.checkpoint.toolChoice') IS json_extract($now,'$.checkpoint.toolChoice') OR json_extract($now,'$.checkpoint.toolChoice.mode')='none')
    AND coalesce(json_extract($now,'$.checkpoint.bridge.delivered'),0)>=coalesce(json_extract($old,'$.checkpoint.bridge.delivered'),0)`,
      )
      .get({ old: known, now: saved })
  );
}
/** One live executor can open several independent approvals. Queue only local registrations,
 * never the producer, so siblings cannot overwrite each other's published snapshots. */
export class SuspensionWrites {
  private tails = new WeakMap<Run, Promise<void>>();
  constructor(
    private s: Store,
    private record: RecordChange,
  ) {}
  open(
    run: Run,
    approval: Approval,
    signal: AbortSignal = new AbortController().signal,
    step?: ExecutionStep,
  ) {
    if (
      approval.runId !== run.id ||
      approval.owner !== run.owner ||
      approval.status !== 'pending' ||
      approval.response !== undefined ||
      !Number.isFinite(approval.expiresAt) ||
      (step &&
        (step.runId !== run.id ||
          step.id !== approval.stepId ||
          step.status !== 'pending' ||
          step.name !== approval.detail.tool))
    )
      throw failed();
    return this.enqueue(
      run,
      JSON.parse(JSON.stringify({ opening: approval, step })) as Intent,
      signal,
    );
  }
  park(run: Run, kind: Wait['kind'], ids: string[], signal: AbortSignal) {
    return this.enqueue(run, { suspension: { kind, approvalIds: [...ids] } }, signal);
  }
  private enqueue(run: Run, intent: Intent, signal: AbortSignal): void | Promise<void> {
    const original = epoch(run),
      previous = this.tails.get(run);
    const work = () => {
      const ready = afterRegistration(
        this.s.terminalPublications,
        run.id,
        () => this.s.terminalPublications.requireConfirmed(run.id),
        true,
      );
      return ready
        ? ready.then(() => this.register(run, intent, signal, original))
        : this.register(run, intent, signal, original);
    };
    const wait = previous ? previous.then(work) : work();
    if (!wait) return;
    const tail = wait.finally(() => {
      if (this.tails.get(run) === tail) this.tails.delete(run);
    });
    this.tails.set(run, tail);
    return tail;
  }
  private register(
    live: Run,
    intent: Intent,
    signal: AbortSignal,
    expected: string,
  ): void | Promise<void> {
    const s = this.s,
      runId = live.id,
      open = 'opening' in intent ? intent.opening : undefined,
      proposed = 'step' in intent ? intent.step : undefined,
      park = 'suspension' in intent ? intent.suspension : undefined;
    const boundary = open ? 'opening' : 'suspension',
      attempt = id(open ? 'open' : 'park');
    const guard = s.runCheckpoints.guard(live, signal);
    const check = () => {
      guard();
      if (epoch(live) !== expected) throw s.terminalPublications.detachedRun(runId, boundary);
      if (open && Date.now() >= open.expiresAt)
        throw new Fault(
          open.kind === 'client_tool' ? 'client_tool_timeout' : 'approval_expired',
          'The action expired before it could be opened.',
          409,
        );
    };
    check();
    const owner = s.runCheckpoints.sourceOf(live);
    let initial: ReturnType<typeof capture> | undefined, initialFence: (() => boolean) | undefined;
    const remember = (state: ReturnType<typeof capture>) => {
      if (
        !['in_progress', 'requires_action'].includes(state.view.status) ||
        state.view.checkpoint.suspension ||
        !ownsSource(s, owner?.saved, state.saved)
      )
        throw s.terminalPublications.detachedRun(runId, boundary);
      initial = state;
      initialFence = sameParkedGeneration(
        s,
        state.view,
        state.saved,
        state.summary,
        state.origin,
        true,
      );
    };
    const until =
      performance.now() + Math.min(5000, Number(s.prepare('PRAGMA busy_timeout').get()!.timeout));
    let held: PendingTerminalCommit | undefined,
      confirmed: (() => boolean) | undefined,
      publishedFence: (() => boolean) | undefined,
      retries = 0,
      committed = false;
    const protect = () =>
      s.runCheckpoints.protectRegistration(live, boundary, () => {
        if (initialFence?.() || publishedFence?.()) return true;
        const latest = s.runCheckpoints.sourceOf(live);
        return (
          !!latest &&
          (!initial || latest !== owner) &&
          latest.scope === owner?.scope &&
          latest.matches() &&
          (!initial || capture(s, live, boundary).origin.ordinal === initial.origin.ordinal)
        );
      });
    const continueLive = () => {
      if (
        signal.aborted ||
        (live.checkpoint.deadlineAt !== undefined && Date.now() >= live.checkpoint.deadlineAt)
      ) {
        protect();
        checkAbort(signal);
        throw new ElapsedRunDeadline();
      }
    };
    const verify = (): void | Promise<void> => {
      if (epoch(live) !== expected) throw s.terminalPublications.detachedRun(runId, boundary);
      const peer = s.terminalPublications.issue(runId);
      if (peer) {
        return peer.settlement.then((state) => {
          if (state === 'stopped') throw peer;
          return verify();
        });
      }
      try {
        if (confirmed?.()) {
          return continueLive();
        }
      } catch (error) {
        if (signal.aborted || error instanceof ElapsedRunDeadline) throw error;
        if (isWriteUnavailable(error)) {
          const issue = s.terminalPublications.hold(
            runId,
            boundary,
            () => {
              try {
                return confirmed?.() ? 'committed' : 'unknown';
              } catch {
                return 'unknown';
              }
            },
            () => {},
          );
          return issue.settlement.then((state) => {
            if (state !== 'committed') throw issue;
            continueLive();
          });
        }
      }
      throw s.terminalPublications.detachedRun(runId, boundary);
    };
    const write = (): undefined => {
      check();
      const now = capture(s, live, boundary),
        latest = s.runCheckpoints.sourceOf(live);
      if (!initial) remember(now);
      const base = initial!;
      const unchanged =
        now === base ||
        (now.saved === base.saved &&
          now.summary === base.summary &&
          now.origin.cursor === base.origin.cursor);
      if (
        now.origin.ordinal !== base.origin.ordinal ||
        now.view.checkpoint.suspension ||
        !['in_progress', 'requires_action'].includes(now.view.status) ||
        (!unchanged &&
          (latest === owner
            ? !initialFence!()
            : !latest || !ownsSource(s, latest.saved, now.saved)))
      )
        throw s.terminalPublications.detachedRun(runId, boundary);
      const beforeView = now.view;
      const next = { ...beforeView, checkpoint: { ...beforeView.checkpoint } };
      if (park) next.checkpoint.suspension = { ...park, approvalIds: [...park.approvalIds] };
      const decisions = park ? parkedDecisions(s, next) : undefined;
      const steps = registrationSteps(
        s,
        next,
        open ? [open] : decisions!.actions,
        boundary,
        proposed,
      );
      const newStep = proposed && !steps.length ? proposed : undefined;
      const known = decisions?.openings ?? [],
        priorActions = decisions?.all ?? '[]';
      const prior = checkpointProof(s, beforeView, now.saved, now.summary, JSON.stringify(known), {
        registration: now.origin,
        kind: boundary,
        steps: JSON.stringify(steps),
        approved: priorActions,
        missingAction: open?.id,
        missingStep: newStep?.id,
      });
      if (!prior()) throw s.terminalPublications.detachedRun(runId, boundary);
      const events: EventInput[] = [];
      if (newStep)
        events.push({
          type: 'tool.queued',
          data: { step_id: newStep.id, tool: newStep.name, effect: newStep.effect },
        });
      events.push(
        open
          ? { type: 'run.requires_action', data: { approval: structuredClone(open) } }
          : park!.kind === 'approval'
            ? { type: 'run.parked', data: { reason: 'approval', approval_ids: park!.approvalIds } }
            : { type: 'run.queued', data: { reason: 'fairness', phase: next.checkpoint.phase } },
      );
      next.status = park?.kind === 'scheduling' ? 'queued' : 'requires_action';
      let stored = priorActions;
      this.record(next, events, {
        live,
        resolveActions: open
          ? (view, batch) => {
              if (newStep) {
                const raw = JSON.stringify(newStep);
                s.prepare('INSERT INTO steps(id,run_id,payload) VALUES(?,?,?)').run(
                  newStep.id,
                  runId,
                  raw,
                );
                steps.push([newStep.id, raw]);
              }
              const raw = sealOpening(view, open, attempt, batch.at(-1)!);
              s.prepare('INSERT INTO approvals(id,run_id,owner,payload) VALUES(?,?,?,?)').run(
                open.id,
                runId,
                live.owner,
                raw,
              );
              stored = JSON.stringify([[open.id, raw]]);
              return [structuredClone(open)];
            }
          : undefined,
        beforeSnapshot: park
          ? (view, batch) => {
              view.checkpoint.suspension!.registration = sealSuspension(
                view,
                decisions!.bindings,
                steps,
                attempt,
                batch[0]!,
              );
            }
          : undefined,
        commit: (view, saved, summary, batch, publish) => {
          const first = batch[0]!.id,
            last = batch.at(-1)!;
          if (
            batch.length !== events.length ||
            first <= now.origin.cursor ||
            last.type !== events.at(-1)!.type
          )
            throw failed();
          const encoded = encodeCheckpointEvents(batch),
            audit = encodeCheckpointEvents(batch, known);
          const stepFacts = JSON.stringify(steps),
            exact = checkpointProof(s, view, saved, summary, audit, {
              registration: now.origin,
              kind: boundary,
              event: last.id,
              approved: stored,
              steps: stepFacts,
            });
          if (!exact()) throw failed();
          check();
          const fence = sameParkedGeneration(
            s,
            view,
            saved,
            summary,
            { ordinal: now.origin.ordinal, cursor: last.id },
            true,
          );
          publishedFence = () => !!confirmed?.();
          // Publication callbacks may already have cast a vote. Recheck the immutable
          // request/registration, not the mutable pending status or waiting_on summary.
          confirmed = () => {
            if (exact()) return true;
            if (!fence() || !registrationRowsMatch(s, runId, audit, stepFacts)) return false;
            if (open) {
              const found = confirmedApproval(s, view, open.id);
              return !!found && decodedApproval(found.source).openingReceipt?.attempt === attempt;
            }
            const current = capture(s, live, boundary).view;
            if (current.checkpoint.suspension?.registration?.attempt !== attempt) return false;
            parkedDecisions(s, current);
            return true;
          };
          try {
            commitAction(
              s,
              runId,
              boundary,
              first,
              prior,
              exact,
              () => {
                const output = JSON.stringify(view.output);
                return () => {
                  committed = true;
                  const restored = JSON.parse(saved) as Run;
                  restored.output = JSON.parse(output);
                  publish(restored, decodeCheckpointEvents(runId, encoded));
                };
              },
              (issue) => {
                held = issue;
              },
              () => new AbsentRegistration(),
            );
            committed = true;
          } catch (error) {
            if (s.db.isTransaction && isWriteUnavailable(error)) throw new AbsentRegistration();
            throw error;
          }
        },
      });
    };
    // The uncontended path captures its source once under the lock; a waiter must pin it before yielding.
    const enter = () =>
      s.fileWriter.prepare(live.owner, guard, write, {
        until,
        onWait: () => {
          if (!initial) remember(capture(s, live, boundary));
        },
      });
    const recover = async (error: unknown): Promise<void> => {
      for (;;) {
        if (error instanceof PendingTerminalCommit) {
          if (error !== held && !isActionBoundary(error.boundary)) throw error;
          const state = await error.settlement;
          if (state === 'stopped') throw error;
          if (committed || (error === held && state === 'committed')) return verify();
        } else if (
          !(error instanceof AbsentRegistration) &&
          !(isWriteUnavailable(error) && !committed)
        )
          throw error;
        checkAbort(signal);
        if (live.checkpoint.deadlineAt !== undefined && Date.now() >= live.checkpoint.deadlineAt)
          throw new ElapsedRunDeadline();
        if (s.db.isTransaction) throw s.terminalPublications.detachedRun(runId, boundary);
        if (
          (!(error instanceof PendingTerminalCommit && error !== held) && ++retries > 2) ||
          performance.now() >= until
        )
          throw failed();
        held = undefined;
        try {
          const next = enter();
          if (next) await next;
        } catch (e) {
          error = e;
          continue;
        }
        return verify();
      }
    };
    const preserve = (error: unknown): never => {
      protect();
      throw error;
    };
    try {
      let result: void | Promise<void>;
      try {
        const wait = enter();
        result = wait ? wait.then(verify, recover) : verify();
      } catch (error) {
        if (
          error instanceof PendingTerminalCommit ||
          error instanceof AbsentRegistration ||
          isWriteUnavailable(error)
        )
          result = recover(error);
        else throw error;
      }
      return result?.catch(preserve);
    } catch (error) {
      preserve(error);
    }
  }
}
