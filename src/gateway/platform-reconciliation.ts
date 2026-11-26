import { LEGACY_SUBJECT, terminal, type RunStatus } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { isWriteContended, isWriteUnavailable } from '../store/checkpoint.js';
import type { Store } from '../store/store.js';
import { withoutSqliteBusyWait } from '../store/write-lock.js';
import type { PlatformBilling, UnsettledHold } from './platform-billing.js';
import { transaction } from './platform-db.js';
import type { ReconcileResult } from './platform-types.js';

const PAGE = 64;
const RETRY_MS = 5000;
const FIRST_BUSY_MS = 25;
const BLOCKED_ACCOUNT_LIMIT = 256;
type Attempt = keyof ReconcileResult | 'owned' | 'gone';
type Sweep = { through: string; after: string | null; retry: boolean; blocked: Set<string> };
type Outcome = { status: RunStatus; tokens: number; count: 'settled' | 'interrupted' };
const invalid = () =>
  new Fault('persistence_failed', 'Platform settlement evidence is inconsistent.', 500);

/** Legacy holds only. Current admissions settle their quota and platform balance together. */
export class PlatformReconciliation {
  private startup?: NodeJS.Immediate;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private sweep?: Sweep;
  private backoff = FIRST_BUSY_MS;
  private warned = false;

  constructor(
    private readonly store: Store,
    private readonly billing: PlatformBilling,
    private readonly owner: string,
  ) {}

  start(): void {
    if (!this.closed && !this.startup && !this.timer)
      this.startup = setImmediate(() => {
        this.startup = undefined;
        this.tick();
      }).unref();
  }

  close(): void {
    this.closed = true;
    if (this.startup) clearImmediate(this.startup);
    clearTimeout(this.timer);
    this.startup = undefined;
    this.timer = undefined;
  }

  /** Internal one-pass reconciliation. The startup runner uses bounded turns instead. */
  reconcile(): ReconcileResult {
    if (this.store.db.isTransaction) throw invalid();
    return withoutSqliteBusyWait(this.store.db, () => {
      const result: ReconcileResult = { settled: 0, interrupted: 0, pending: 0 };
      const through = this.billing.unsettledCeiling();
      if (through === null) return result;
      let after: string | null = null;
      for (;;) {
        const page = this.billing.unsettledPage(after, through, PAGE);
        for (const row of page) {
          const attempt = this.attempt(row);
          if (attempt === 'owned') result.pending++;
          else if (attempt !== 'gone') result[attempt]++;
          after = row.id;
        }
        if (page.length < PAGE) return result;
      }
    });
  }

  private blocker(runId: string): 'owned' | 'pending' | undefined {
    if (this.store.prepare('SELECT 1 FROM api_key_pending_runs WHERE run_id=?').get(runId))
      return 'owned';
    if (this.store.terminalPublications.issue(runId) || this.store.accountingReadbacks.has(runId))
      return 'pending';
    return undefined;
  }

  private attempt(row: UnsettledHold): Attempt {
    const { runId } = row;
    if (!runId) throw invalid();
    const blocker = this.blocker(runId);
    if (blocker) return blocker;
    // Avoid a writer transaction for live legacy runs. The write path rechecks everything.
    const hint = this.store.prepare('SELECT status FROM runs WHERE id=?').get(runId);
    if (hint && !terminal(hint.status as RunStatus)) return 'pending';
    return transaction(this.store.db, () => {
      const current = this.billing.unsettledHold(row.id);
      if (!current) return 'gone';
      if (
        current.runId !== runId ||
        current.accountId !== row.accountId ||
        current.agent !== row.agent
      )
        throw invalid();
      const owned = this.blocker(runId);
      if (owned) return owned;
      const outcome = this.outcome(row, runId);
      if (!outcome) return 'pending';
      this.billing.settleRun(runId, outcome.status, outcome.tokens);
      return outcome.count;
    });
  }

  private outcome(hold: UnsettledHold, runId: string): Outcome | undefined {
    const row = this.store
      .prepare(
        `SELECT owner,subject,agent_id,status,
      CASE WHEN status IN ('completed','failed','cancelled','incomplete','interrupted') AND json_valid(payload)
        THEN json_array(json_extract(payload,'$.id'),json_extract(payload,'$.owner'),
          json_extract(payload,'$.subject'),json_extract(payload,'$.agentId'),json_extract(payload,'$.status'),
          json_type(payload,'$.usage'),json_extract(payload,'$.usage.total_tokens')) END AS evidence
      FROM runs WHERE id=?`,
      )
      .get(runId);
    // Only an absent row refunds an orphaned hold. Unreadable or foreign evidence never does.
    if (!row) return { status: 'interrupted', tokens: 0, count: 'interrupted' };
    const subject = row.subject ?? LEGACY_SUBJECT;
    if (
      row.owner !== this.owner ||
      (subject !== LEGACY_SUBJECT && subject !== `acct:${hold.accountId}`) ||
      (hold.agent !== null && row.agent_id !== hold.agent)
    )
      throw invalid();
    const status = row.status as RunStatus;
    if (!terminal(status)) return;
    if (typeof row.evidence !== 'string') throw invalid();
    const [id, owner, savedSubject, agent, savedStatus, usageType, tokens] = JSON.parse(
      row.evidence,
    ) as unknown[];
    if (
      id !== runId ||
      owner !== this.owner ||
      (savedSubject != null && savedSubject !== subject) ||
      agent !== row.agent_id ||
      savedStatus !== status
    )
      throw invalid();
    if (usageType === null || usageType === 'null') return { status, tokens: 0, count: 'settled' };
    if (
      usageType !== 'object' ||
      typeof tokens !== 'number' ||
      !Number.isSafeInteger(tokens) ||
      tokens < 0
    )
      throw invalid();
    return { status, tokens, count: 'settled' };
  }

  private tick(): void {
    this.timer = undefined;
    if (this.closed) return;
    let delay: number | undefined;
    try {
      delay = this.store.db.isTransaction
        ? this.busy()
        : withoutSqliteBusyWait(this.store.db, () => this.slice());
    } catch (error) {
      if (this.store.db.isTransaction || isWriteContended(error)) delay = this.busy();
      else {
        this.warn();
        delay = RETRY_MS;
      }
    }
    if (delay !== undefined && !this.closed)
      this.timer = setTimeout(() => this.tick(), delay).unref();
    else this.warned = false;
  }

  private slice(): number | undefined {
    const end = performance.now() + 4;
    if (!this.sweep) {
      const through = this.billing.unsettledCeiling();
      if (through === null) return;
      this.sweep = { after: null, through, retry: false, blocked: new Set() };
    }
    const sweep = this.sweep;
    const page = this.billing.unsettledPage(sweep.after, sweep.through, PAGE);
    let visited = 0;
    for (const row of page) {
      if (!sweep.blocked.has(row.accountId)) {
        try {
          if (this.attempt(row) === 'pending') sweep.retry = true;
        } catch (error) {
          if (this.store.db.isTransaction || isWriteContended(error)) return this.busy();
          this.warn();
          // On storage failure (including a lost COMMIT reply), revisit the same ID.
          // The next page can only include it if its hold still exists and is unsettled.
          if (isWriteUnavailable(error)) return RETRY_MS;
          // Let other accounts progress, but do not let a later hold spend the same
          // wallet's balance ahead of a row with bad evidence.
          if (sweep.blocked.size >= BLOCKED_ACCOUNT_LIMIT) {
            this.sweep = undefined;
            return RETRY_MS;
          }
          sweep.blocked.add(row.accountId);
          sweep.retry = true;
        }
      }
      sweep.after = row.id;
      visited++;
      this.backoff = FIRST_BUSY_MS;
      if (performance.now() >= end) break;
    }
    if (visited < page.length || page.length === PAGE) return 0;
    this.sweep = undefined;
    return sweep.retry ? RETRY_MS : undefined;
  }

  private busy(): number {
    const delay = this.backoff;
    this.backoff = Math.min(1000, delay * 2);
    return delay;
  }

  private warn(): void {
    if (this.warned) return;
    this.warned = true;
    process.emitWarning(
      'Legacy platform settlement could not be confirmed and will be checked again.',
      'OAAPlatformReconcile',
    );
  }
}
