/**
 * 准入与运行槽：排队、运行槽计数（含委托借出与领回）、停车表与唤醒定时器、占用采样与排队估计。
 * 由 Kernel 持有；需要的内核能力经 AdmissionRuntime 显式传入。
 */
import type { AgentBundle, Run } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import type { Store } from '../store/store.js';
import { WebhookCaptureUnavailable, isWriteUnavailable } from '../store/checkpoint.js';
import { PendingTerminalCommit, isActionBoundary } from '../store/terminal-publication.js';
import { parkedDecisions } from '../store/parked-decisions.js';
import { ParkedWakes } from './parked-wakes.js';
import type { NodeHub } from '../fabric/network.js';
import { responseObject } from './response-object.js';
import { parkedFailure } from './client-tools.js';
import { estimateStart, type Sample } from './queue-estimate.js';
import { terminalEventType } from './run-state.js';
import type { KernelLimits, QueueInsight } from './types.js';
import { AdmissionQueue } from './admission-queue.js';

type AgentIdentity = Pick<Run, 'owner' | 'agentId'>;
const sampleKey = ({ owner, agentId }: AgentIdentity) => JSON.stringify([owner, agentId]);
const MAX_TIMING_PROFILES = 1024;

/** 准入需要的内核能力。 */
export interface AdmissionRuntime {
  readonly store: Store;
  readonly hub: NodeHub;
  readonly limits: KernelLimits;
  closing(): boolean;
  /** 启动一次执行（内核主流程）。 */
  execute(run: Run, bundle: AgentBundle): Promise<void>;
  releaseRun(run: Run): void;
}

export class Admission {
  readonly tasks = new Map<string, Promise<void>>();
  /** These slots own a queued run until its start or failure is durable. */
  readonly starting = new Set<string>();
  readonly parked = new Map<string, NodeJS.Timeout | undefined>();
  private readonly retrying = new Map<string, boolean>();
  private readonly unreadable = new Set<string>();
  private readWake?: NodeJS.Timeout;
  private readDelay = 20;
  readonly queue = new AdmissionQueue();
  /**
   * 占用运行槽的运行数。不变量：执行中的运行数 = active + 借出运行槽的父运行数；
   * 0 <= active <= maxActiveRuns（只在中止拆除时，归还运行槽的父运行可以不等空位，短暂超出）。
   * 一个父运行无论并行多少个委托，最多借出一个运行槽。
   */
  active = 0;
  /** 借出运行槽的父运行：正在等的委托数，以及（全部等完、正在等空位时）领回运行槽的回调。 */
  readonly lent = new Map<string, { count: number; waiter?: () => void }>();
  private reclaimWaiters: (() => void)[] = [];
  slotBreaches = 0;
  /** Runs holding a slot now: when they were admitted and whose occupancy sample they feed. */
  private admitted = new Map<string, { at: number; agent: AgentIdentity }>();
  /** Recent executions, newest profile last; at most 50 observations per profile. */
  private occupancy = new Map<string, number[]>();
  /** Stored-duration fallback per owner+agent, refreshed at most every 5 s. */
  private storedDurations = new Map<string, { at: number; sample: number[] }>();
  readonly wakes: ParkedWakes;
  constructor(private readonly rt: AdmissionRuntime) {
    this.wakes = new ParkedWakes(rt.store, {
      closing: () => rt.closing(),
      parked: (id) => this.parked.has(id),
      queued: (id) => {
        this.enqueue(id);
        setImmediate(() => {
          if (!rt.closing() && this.parked.has(id)) {
            this.scheduleParked(id);
            this.pump();
          }
        });
      },
      retry: (id, immediate) => this.retryParked(id, immediate ? 0 : 1000),
      cancelLocked: (run) =>
        this.finishParked(
          run,
          'cancelled',
          'cancelled',
          'Execution was cancelled while awaiting approval.',
          'owned',
        ),
    });
  }
  /** 运行槽计数的不变量检查：违反时记数并发出进程警告（测试通过 stats().breaches 断言）。 */
  private checkSlots(): void {
    if (this.active >= 0 && this.active <= this.rt.limits.maxActiveRuns) return;
    this.slotBreaches++;
    process.emitWarning(`Kernel slot invariant violated: active=${this.active}`, 'OAAInvariant');
  }
  /** 父运行开始等子运行：同一父运行的第一个委托（0→1）借出运行槽，让子运行能入场。 */
  lendSlot(runId: string): void {
    const held = this.lent.get(runId);
    if (!held) {
      this.lent.set(runId, { count: 1 });
      this.active--;
      this.checkSlots();
      this.pump();
    } else if (held.waiter) {
      // 正在等空位领回运行槽时又发起了委托：运行槽仍算借出，不必再领回。
      held.count = 1;
      held.waiter();
    } else held.count++;
  }
  /** 最后一个委托等完（1→0）时领回运行槽；没有空位就等，中止或关闭时直接领回。 */
  reclaimSlot(runId: string, signal: AbortSignal): Promise<void> {
    const held = this.lent.get(runId);
    if (!held || --held.count > 0) return Promise.resolve();
    const take = () => {
      this.lent.delete(runId);
      this.active++;
    };
    if (this.active < this.rt.limits.maxActiveRuns || signal.aborted || this.rt.closing()) {
      take();
      if (!signal.aborted && !this.rt.closing()) this.checkSlots();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const settle = (takeSlot: boolean) => {
        signal.removeEventListener('abort', onAbort);
        this.reclaimWaiters = this.reclaimWaiters.filter((w) => w !== grant);
        delete held.waiter;
        if (takeSlot) take();
        resolve();
      };
      const grant = () => settle(true);
      const onAbort = () => settle(true);
      held.waiter = () => settle(false);
      this.reclaimWaiters.push(grant);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  /** A run left its slot (finished, parked or yielded): remember how long it held it. */
  private recordOccupancy(runId: string): void {
    const held = this.admitted.get(runId);
    if (!held) return;
    this.admitted.delete(runId);
    const key = sampleKey(held.agent);
    const sample = this.occupancy.get(key) ?? [];
    sample.push(Date.now() - held.at);
    if (sample.length > 50) sample.shift();
    this.occupancy.delete(key);
    this.occupancy.set(key, sample);
    if (this.occupancy.size > MAX_TIMING_PROFILES) {
      const oldest = this.occupancy.keys().next().value!;
      this.occupancy.delete(oldest);
      // A prior fallback may predate the observations that just aged out.
      this.storedDurations.delete(oldest);
    }
  }
  /** Observed occupancy when there is enough of it; otherwise recent stored durations. */
  private sampleFor(agent: AgentIdentity, key: string): Sample {
    const observed = this.occupancy.get(key) ?? [];
    if (observed.length >= 5) return observed;
    const cached = this.storedDurations.get(key);
    if (cached && Date.now() - cached.at < 5_000)
      return cached.sample.length ? cached.sample : observed;
    const stored = this.rt.store.recentDurations(agent.owner, agent.agentId);
    this.storedDurations.set(key, { at: Date.now(), sample: stored });
    if (this.storedDurations.size > MAX_TIMING_PROFILES)
      this.storedDurations.delete(this.storedDurations.keys().next().value!);
    return stored.length ? stored : observed;
  }
  /**
   * Queue transparency for a run that is waiting: kernel admission (queued) or node capacity
   * (in progress but its current work is still queued on the hub). `position` and `ahead` only
   * count the same owner's runs; `estimated_start_ms` is a slot-simulation estimate from now
   * (see queue-estimate.ts) or a node execution estimate, not a commitment.
   */
  queueInsight(runId: string, owner: string, status: Run['status']): QueueInsight | undefined {
    return this.queueInsights(owner, [{ id: runId, status }]).get(runId);
  }

  queueInsights(owner: string, targets: readonly Pick<Run, 'id' | 'status'>[]) {
    const result = new Map<string, QueueInsight>();
    const requested = new Set<string>();
    for (const { id, status } of targets) {
      if (status === 'in_progress') {
        const waiting = this.rt.hub.waiting(id, owner);
        if (waiting) result.set(id, waiting);
      } else if (status === 'queued') {
        if (!this.queue.has(id))
          result.set(id, {
            position: null,
            ahead: null,
            reason: 'unknown',
            estimated_start_ms: null,
          });
        else requested.add(id);
      }
    }
    if (!requested.size) return result;
    const queue: string[] = [];
    let remaining = requested.size;
    for (const id of this.queue) {
      queue.push(id);
      if (requested.has(id) && --remaining === 0) break;
    }
    const identities = this.rt.store.queuedRunIdentities(queue.slice(0, -1));
    const samples = new Map<string, Sample>();
    const sample = (agent: AgentIdentity) => {
      const key = sampleKey(agent);
      let value = samples.get(key);
      if (value === undefined) {
        value = this.sampleFor(agent, key);
        samples.set(key, value);
      }
      return value;
    };
    const now = Date.now();
    const active = [...this.admitted.values()].map((a) => ({
      sample: sample(a.agent),
      elapsed: now - a.at,
    }));
    const ahead: Sample[] = [];
    let sameOwner = 0;
    for (const id of queue) {
      if (requested.has(id)) {
        const recorded = this.rt.store.queueReason(id);
        result.set(id, {
          position: sameOwner + 1,
          ahead: sameOwner,
          reason:
            recorded === 'fairness'
              ? 'fairness'
              : recorded === 'approval_resolved'
                ? 'approval'
                : 'admission',
          estimated_start_ms: estimateStart({ slots: this.rt.limits.maxActiveRuns, active, ahead }),
        });
      }
      // Global order informs the estimate, but only same-owner positions are returned.
      const identity = identities.get(id);
      if (identity) {
        if (identity.owner === owner) sameOwner++;
        ahead.push(sample(identity));
      }
    }
    return result;
  }
  pump(): void {
    // 等完委托、等空位领回运行槽的父运行先于排队的新运行。
    while (this.active < this.rt.limits.maxActiveRuns && this.reclaimWaiters.length)
      this.reclaimWaiters.shift()!();
    if (this.rt.closing()) return;
    // 旧任务还没清理完（让出或换人后在 .finally 之前就回到了队列）的运行不启动第二个 execute：
    // 放回队尾，旧任务的 .finally 会再 pump 一次。本轮只看一遍队列，不会忙等。
    const deferred: string[] = [];
    while (this.active < this.rt.limits.maxActiveRuns && this.queue.size) {
      const runId = this.queue.take()!;
      if (this.tasks.has(runId) || this.unreadable.has(runId)) {
        deferred.push(runId);
        continue;
      }
      if (!this.scheduleParked(runId)) {
        deferred.push(runId);
        continue;
      }
      let queuedRun: Run, bundle: AgentBundle;
      try {
        const queued = this.rt.store.queuedRun(runId);
        if (!queued) continue;
        queuedRun = queued;
        bundle = this.rt.store.bundle(queued.owner, queued.agentId, queued.digest);
        if (bundle?.digest !== queued.digest || bundle.agent?.id !== queued.agentId) {
          this.rt.store.terminalPublications.detachedRun(runId, 'start');
          continue;
        }
      } catch (error) {
        if (isWriteUnavailable(error)) {
          // A failed read has sent no work. Retry admission, not execution, without holding a slot.
          this.deferRead(runId);
          deferred.push(runId);
          continue;
        }
        if (
          error instanceof SyntaxError ||
          (error instanceof Fault &&
            ['agent_not_found', 'run_not_found', 'invalid_output_event'].includes(error.code)) ||
          (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR')
        ) {
          this.rt.store.terminalPublications.detachedRun(runId, 'start');
          continue;
        }
        throw error;
      }
      this.clearParked(runId);
      this.active++;
      this.admitted.set(runId, {
        at: Date.now(),
        agent: { owner: queuedRun.owner, agentId: queuedRun.agentId },
      });
      const p = this.rt.execute(queuedRun, bundle).finally(() => {
        this.active--;
        if (this.tasks.get(runId) === p) this.tasks.delete(runId);
        this.recordOccupancy(runId);
        this.scheduleParked(runId);
        this.pump();
      });
      this.tasks.set(runId, p);
    }
    for (const runId of deferred) this.enqueue(runId);
  }
  private deferRead(id: string) {
    this.unreadable.add(id);
    if (this.readWake || this.rt.closing()) return;
    this.readWake = setTimeout(() => {
      this.readWake = undefined;
      this.unreadable.clear();
      this.pump();
      if (!this.readWake) this.readDelay = 20;
    }, this.readDelay).unref();
    this.readDelay = Math.min(1000, this.readDelay * 2);
  }
  stopAdmissionReads() {
    clearTimeout(this.readWake);
    this.readWake = undefined;
    this.unreadable.clear();
  }
  /** 入队；已经在队列里的运行不重复入队。 */
  enqueue(runId: string): void {
    this.queue.append(runId);
  }
  clearParked(runId: string): void {
    clearTimeout(this.parked.get(runId));
    this.parked.delete(runId);
    this.retrying.delete(runId);
  }
  finishParked(
    run: Run,
    status: 'failed' | 'cancelled' | 'interrupted' | 'incomplete',
    code?: string,
    message?: string,
    writer?: 'owned' | 'try',
  ): void {
    run.status = status;
    if (code && message) run.error = { code, message };
    delete run.checkpoint.suspension;
    this.rt.store.checkpointActions(
      run,
      'expire',
      [],
      (view) => ({
        type: terminalEventType(status),
        data: { response: responseObject(view) },
      }),
      () => {
        this.clearParked(run.id);
        this.queue.remove(run.id);
      },
      () => this.rt.releaseRun(run),
      writer,
    );
  }
  scheduleParked(runId: string): boolean {
    if (this.rt.store.actionWrites.has(runId)) return false;
    if (this.rt.closing() || this.tasks.has(runId) || !this.parked.has(runId)) return true;
    if (this.retrying.get(runId) || this.wakes.has(runId)) return false;
    try {
      const pending = this.rt.store.terminalPublications.issue(runId);
      if (pending) throw pending;
      this.checkParked(runId);
      if (this.retrying.get(runId) === false) this.retrying.delete(runId);
      return !this.wakes.has(runId) && !this.retrying.get(runId);
    } catch (error) {
      if (error instanceof PendingTerminalCommit) {
        this.retrying.set(runId, true);
        void error.settlement.then((state) => {
          this.retrying.delete(runId);
          if (
            (state === 'absent' || (state === 'committed' && isActionBoundary(error.boundary))) &&
            !this.rt.closing() &&
            this.parked.has(runId)
          ) {
            this.scheduleParked(runId);
            this.pump();
          }
        });
        return false;
      }
      if (
        !(
          error instanceof WebhookCaptureUnavailable ||
          (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR')
        ) ||
        !this.parked.has(runId)
      )
        throw error;
      // A committed approval remains authoritative; retry only its scheduling checkpoint.
      if (!this.retrying.has(runId))
        process.emitWarning(
          'A parked decision could not be checkpointed; scheduling will retry.',
          'OAAParkedCheckpoint',
        );
      this.retryParked(runId, 1000);
      return false;
    }
  }
  private retryParked(runId: string, ms: number) {
    if (this.rt.closing() || !this.parked.has(runId)) return;
    clearTimeout(this.parked.get(runId));
    this.retrying.set(runId, true);
    this.parked.set(
      runId,
      setTimeout(() => {
        this.retrying.set(runId, false);
        this.scheduleParked(runId);
        this.pump();
      }, ms).unref(),
    );
  }
  private checkParked(runId: string): void {
    const run = this.rt.store.parkedRun(runId);
    if (!run) {
      this.rt.store.terminalPublications.requireConfirmed(runId);
      this.clearParked(runId);
      return;
    }
    const deadline = run.checkpoint.deadlineAt ?? Infinity;
    const now = Date.now();
    if (now >= deadline) {
      this.finishParked(
        run,
        'incomplete',
        'run_timeout',
        'The run deadline expired while waiting.',
        'try',
      );
      return;
    }
    let wakeAt = deadline;
    if (run.checkpoint.suspension) {
      const decisions = parkedDecisions(this.rt.store, run),
        actions = decisions.actions;
      const failure = parkedFailure(actions, now);
      if (failure) {
        this.finishParked(run, 'failed', ...failure, 'try');
        return;
      }
      if (run.status === 'requires_action' && actions.some((a) => a.status === 'approved')) {
        clearTimeout(this.parked.get(runId));
        this.parked.set(runId, undefined);
        this.wakes.begin(run, decisions);
        return;
      }
      wakeAt = Math.min(
        deadline,
        ...actions.filter((a) => a.status === 'pending').map((a) => a.expiresAt),
      );
    }
    clearTimeout(this.parked.get(runId));
    if (!Number.isFinite(wakeAt)) {
      this.parked.set(runId, undefined);
      return;
    }
    this.parked.set(
      runId,
      setTimeout(
        () => {
          this.scheduleParked(runId);
          this.pump();
        },
        Math.max(1, wakeAt - Date.now()),
      ),
    );
  }
}
