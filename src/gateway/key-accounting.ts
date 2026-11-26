import { randomUUID } from 'node:crypto';
import { terminal, type Principal, type Run, type RunStatus } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { permits } from '../fabric/network.js';
import type { UsagePublication } from '../kernel/types.js';
import { isWriteUnavailable } from '../store/checkpoint.js';
import { UnconfirmedRunCommit, type UnconfirmedAdmissionCommit } from '../store/run-creation.js';
import { withSavepoint } from '../store/savepoint.js';
import { runSqliteWrite } from '../store/sqlite-write.js';
import type { Store } from '../store/store.js';
import { KeyQuotaResets, type StageQuota } from './key-quota-resets.js';
import type { AccountKeyPolicy } from './key-types.js';
import type { KeyUsage } from './key-usage.js';
import { keySettlements } from './key-settlement-candidates.js';

const RECOVERY_PAGE = 64;

type AccountingWitness = {
  pendingOwner: string | null;
  pendingKey: string | null;
  tokenKey: string | null;
  countedTokens: number | null;
  tokenReceipt: string | null;
  usageOwner: string | null;
  usedRuns: number | null;
  usedTokens: number | null;
};
type Settlement = {
  keyId: string;
  owner: string;
  run: string;
  total: number;
  status: RunStatus;
  prior: AccountingWitness;
  receipt: string;
  countedTokens: number;
  minimumRuns: number;
  minimumTokens: number;
};
type HeldSettlement = Settlement & { issue: UnconfirmedRunCommit };
type HeldAdmission = {
  owner: string;
  issue: UnconfirmedAdmissionCommit;
  publication: UsagePublication;
};

export class KeyAccounting {
  private timer?: NodeJS.Timeout;
  private warned = false;
  private recoveryAfter = '0';
  private retrySweep = false;
  private readonly held = new Map<string, HeldSettlement>();
  private readonly admissions = new Map<string, HeldAdmission>();
  private readonly resets: KeyQuotaResets;
  constructor(
    private store: Store,
    private usage: KeyUsage,
    private accounts: ReadonlyMap<string, string>,
    private platform: () => AccountKeyPolicy | undefined,
  ) {
    this.resets = new KeyQuotaResets(
      store,
      usage,
      (owner, key) => this.assertResettable(owner, key),
      (owner, key, run, total, status) => this.settle(key, owner, run, total, status),
      () => this.schedule(5000),
    );
  }

  checkInterruptedResume(own: Principal, run: Pick<Run, 'id' | 'agentId'>, self: boolean): void {
    if (own.quota?.expiresAt && Date.now() >= own.quota.expiresAt)
      throw self
        ? new Fault('key_expired', 'API key has expired.', 401)
        : new Fault('run_key_inactive', "The response's API key has expired.", 409);
    if (
      !permits(own.agents, run.agentId) ||
      !(own.scopes.includes('invoke') || own.scopes.includes('admin'))
    )
      throw new Fault('scope_denied', "The response's API key no longer grants this agent.", 403);
    this.assertQuotaWritable(own.keyId);
    if (own.accountId) this.platform()?.checkRun(own.accountId, run.agentId);
    this.usage.checkQuota(own, run.id);
  }

  prepareQueuedRecovery(principal: Principal, run: Run, keyId: string): () => void {
    this.assertQuotaWritable(keyId);
    this.usage.assertConfirmed(keyId);
    if (
      !this.store
        .prepare('SELECT 1 FROM api_key_pending_runs WHERE run_id=? AND owner=? AND key_id=?')
        .get(run.id, run.owner, keyId)
    )
      throw new Fault('not_resumable', 'This response has no confirmed key reservation.', 409);
    if (principal.accountId)
      this.platform()?.checkReservedRun(principal.accountId, run.id, run.agentId);
    // Its original run count and any platform hold have already been charged.
    this.usage.checkQuota(principal, run.id);
    return () => this.usage.rejoin(keyId, run.id);
  }

  stage(keyId: string | undefined, owner: string, run: string, agent?: string) {
    if (!keyId) return;
    this.assertQuotaWritable(keyId);
    this.requireSettled(keyId, owner);
    const account = this.accounts.get(keyId);
    if (account && agent !== undefined) this.platform()?.beginRun(account, run, agent);
    return this.usage.stageBegin(keyId, owner, run);
  }
  holdAdmission(
    keyId: string,
    owner: string,
    issue: UnconfirmedAdmissionCommit,
    publication: UsagePublication,
  ): void {
    this.admissions.set(keyId, { owner, issue, publication });
    this.store.accountingReadbacks.add(issue.runId);
    this.schedule(5000);
  }
  private inspectAdmission(keyId: string, { owner, issue }: HeldAdmission) {
    const seen = issue.inspect();
    if (seen === 'unknown') return seen;
    try {
      const row = this.store
        .prepare('SELECT owner,key_id FROM api_key_pending_runs WHERE run_id=?')
        .get(issue.runId);
      if (seen === 'committed' ? row?.owner === owner && row.key_id === keyId : !row) return seen;
    } catch {
      // A run and its key reservation must agree before publishing either outcome.
    }
    return 'unknown';
  }
  private recoverAdmissions(): void {
    for (let n = Math.min(this.admissions.size, RECOVERY_PAGE); n > 0; n--) {
      const [key, ticket] = this.admissions.entries().next().value!;
      const seen = this.inspectAdmission(key, ticket);
      this.admissions.delete(key);
      if (seen === 'unknown') this.admissions.set(key, ticket);
      else {
        this.store.accountingReadbacks.delete(ticket.issue.runId);
        // Publish only accounting, never rerun submission or enqueue from a readback timer.
        if (seen === 'committed') ticket.publication();
        else ticket.publication.discard();
      }
    }
  }
  begin(...args: Parameters<KeyAccounting['stage']>): void {
    let staged: UsagePublication | undefined;
    try {
      withSavepoint(this.store.db, () => {
        staged = this.stage(...args);
      });
    } catch (error) {
      if (!this.store.db.isTransaction && !isWriteUnavailable(error)) staged?.discard();
      throw error;
    }
    staged?.();
  }
  rejoin(keyId: string | undefined, run: string): void {
    if (!keyId) return;
    withSavepoint(this.store.db, () => this.stageRejoin(keyId, run))?.();
  }
  stageRejoin(keyId: string | undefined, run: string) {
    if (!keyId) return;
    this.assertQuotaWritable(keyId);
    this.requireSettled(keyId);
    this.usage.assertConfirmed(keyId);
    this.usage.markPending(keyId, run);
    if (this.accounts.has(keyId)) this.platform()?.reopenRun(run);
    return () => this.usage.rejoin(keyId, run);
  }
  finish(
    keyId: string | undefined,
    owner: string,
    run: string,
    total = 0,
    status?: RunStatus,
  ): void {
    if (!keyId) return;
    try {
      this.settle(keyId, owner, run, total, status);
    } catch (error) {
      if (!status || !terminal(status)) throw error;
      if (this.held.get(keyId)?.issue === error) return;
      let pending: unknown;
      try {
        pending = this.store
          .prepare('SELECT 1 FROM api_key_pending_runs WHERE run_id=? AND owner=? AND key_id=?')
          .get(run, owner, keyId);
      } catch {
        // The durable admission journal can be retried once storage is readable.
        this.requestSweep();
        return;
      }
      if (!pending) throw error;
      this.requestSweep();
    }
  }
  private requireSettled(keyId: string, owner?: string) {
    const held = this.held.get(keyId);
    if (held && (owner === undefined || held.owner === owner)) throw held.issue;
  }
  private witness(run: string, keyId: string) {
    return this.store
      .prepare(
        `SELECT p.owner AS pendingOwner,p.key_id AS pendingKey,t.key_id AS tokenKey,
          t.tokens AS countedTokens,t.settlement AS tokenReceipt,
          u.owner AS usageOwner,u.used_runs AS usedRuns,u.used_tokens AS usedTokens
         FROM (SELECT 1)
         LEFT JOIN api_key_pending_runs p ON p.run_id=$run
         LEFT JOIN api_key_run_tokens t ON t.run_id=$run
         LEFT JOIN api_key_usage u ON u.key_id=$keyId`,
      )
      .get({ run, keyId }) as AccountingWitness;
  }
  private inspect(ticket: Settlement): 'committed' | 'absent' | 'unknown' {
    try {
      if (this.store.db.isTransaction) return 'unknown';
      const current = this.witness(ticket.run, ticket.keyId);
      if (
        current.pendingKey === null &&
        current.tokenKey === ticket.keyId &&
        current.countedTokens === ticket.countedTokens &&
        current.tokenReceipt === ticket.receipt
      ) {
        const owner = current.usageOwner ?? ticket.owner;
        const runs = current.usedRuns ?? 0;
        const tokens = current.usedTokens ?? 0;
        if (owner !== ticket.owner || runs < ticket.minimumRuns || tokens < ticket.minimumTokens)
          return 'unknown';
        this.usage.confirmSettlement(ticket.keyId, ticket.run, runs, tokens);
        return 'committed';
      }
      const { prior } = ticket;
      if (
        current.pendingOwner === prior.pendingOwner &&
        current.pendingKey === prior.pendingKey &&
        current.tokenKey === prior.tokenKey &&
        current.countedTokens === prior.countedTokens &&
        current.tokenReceipt === prior.tokenReceipt
      )
        return 'absent';
    } catch {
      // Read failure is neither a commit nor a rollback.
    }
    return 'unknown';
  }
  private settle(keyId: string, owner: string, run: string, total: number, status?: RunStatus) {
    const done = !!status && terminal(status);
    if (done) {
      this.requireSettled(keyId, owner);
      this.store.terminalPublications.requireConfirmed(run);
    }
    const outermost = !this.store.db.isTransaction;
    let ticket: Settlement | undefined;
    let publish: UsagePublication | undefined;
    try {
      withSavepoint(this.store.db, () => {
        const usage = Math.max(0, Math.floor(total));
        const receipt = done && outermost ? randomUUID() : undefined;
        const old = receipt ? this.witness(run, keyId) : undefined;
        if (old?.pendingKey != null && (old.pendingKey !== keyId || old.pendingOwner !== owner))
          throw new Fault('persistence_failed', 'Run accounting belongs to a different key.', 500);
        if (old?.usageOwner != null && old.usageOwner !== owner)
          throw new Fault('persistence_failed', 'Key usage belongs to a different owner.', 500);
        const previous =
          old?.tokenKey != null
            ? { keyId: old.tokenKey, tokens: old.countedTokens!, receipt: old.tokenReceipt }
            : null;
        if (done && this.accounts.has(keyId)) this.platform()?.settleRun(run, status, usage);
        publish = this.usage.stageFinish(
          keyId,
          owner,
          run,
          total,
          receipt ? { id: receipt, previous } : undefined,
        );
        if (done) {
          const removed = runSqliteWrite(
            this.store.prepare(
              'DELETE FROM api_key_pending_runs WHERE run_id=? AND owner=? AND key_id=?',
            ),
            run,
            owner,
            keyId,
          );
          if (old?.pendingKey != null && Number(removed.changes) !== 1)
            throw new Fault(
              'persistence_failed',
              'The run accounting journal was not cleared.',
              500,
            );
          if (receipt && old) {
            const counted = previous?.tokens ?? 0;
            ticket = {
              keyId,
              owner,
              run,
              total,
              status,
              prior: old,
              receipt,
              countedTokens: Math.max(usage, counted),
              minimumRuns: old.usedRuns ?? 0,
              minimumTokens: (old.usedTokens ?? 0) + Math.max(0, usage - counted),
            };
          }
        }
      });
    } catch (error) {
      if (this.store.db.isTransaction) throw error;
      if (!ticket || !isWriteUnavailable(error)) {
        publish?.discard();
        throw error;
      }
      const seen = this.inspect(ticket);
      if (seen === 'committed') return;
      if (seen === 'absent' && ticket.prior.pendingKey !== null) {
        publish?.discard();
        throw error;
      }
      const issue = new UnconfirmedRunCommit(run);
      this.held.set(keyId, { ...ticket, issue });
      this.store.accountingReadbacks.add(run);
      this.schedule(5000);
      throw issue;
    }
    publish!();
  }
  recover(): void {
    let pendingResets = false;
    try {
      pendingResets = this.resets.recover();
      this.recoverAdmissions();
      for (let n = Math.min(this.held.size, RECOVERY_PAGE); n > 0; n--) {
        const [key, ticket] = this.held.entries().next().value!;
        const seen = this.inspect(ticket);
        this.held.delete(key);
        if (seen === 'absent') this.usage.discardStage(key, ticket.run);
        if (seen === 'unknown') this.held.set(key, ticket);
        else if (seen === 'absent' && ticket.prior.pendingKey === null) {
          try {
            this.settle(key, ticket.owner, ticket.run, ticket.total, ticket.status);
          } catch {
            if (!this.held.has(key)) this.held.set(key, ticket);
          }
        }
        if (!this.held.has(key)) this.store.accountingReadbacks.delete(ticket.run);
      }
      // Only admissions in the journal are recoverable. Never estimate old, possibly reset usage.
      const rows = keySettlements(this.store, this.recoveryAfter, RECOVERY_PAGE);
      for (const r of rows) {
        try {
          this.settle(
            String(r.key_id),
            String(r.owner),
            String(r.run_id),
            Number(r.total_tokens),
            r.status as RunStatus,
          );
        } catch {
          this.retrySweep = true;
        }
      }
      // Visit later rows before retrying a page that could not settle.
      if (rows.length === RECOVERY_PAGE) {
        this.recoveryAfter = String(rows.at(-1)!.recovery_ordinal);
        this.schedule(0);
        return;
      }
    } catch {
      this.retrySweep = true;
    }
    this.recoveryAfter = '0';
    if (this.retrySweep || this.held.size || this.admissions.size || pendingResets)
      this.schedule(5000);
    else this.warned = false;
    this.retrySweep = false;
  }
  assertResettable(owner: string, keyId: string): void {
    this.requireSettled(keyId, owner);
    this.usage.assertConfirmed(keyId, owner);
  }
  assertQuotaWritable(keyId?: string): void {
    this.resets.assertIdle(keyId);
  }
  resetQuota(owner: string, keyId: string, prepare: () => StageQuota) {
    return this.resets.reset(owner, keyId, prepare);
  }
  stopResets(): void {
    this.resets.stop();
  }
  private requestSweep() {
    // A newly terminal run may be behind a page cursor while another sweep is already queued.
    if (this.recoveryAfter !== '0') this.retrySweep = true;
    this.schedule(5000);
  }
  private schedule(delay: number) {
    if (this.timer) return;
    if (delay && !this.warned) {
      this.warned = true;
      process.emitWarning(
        'Run accounting could not be confirmed; pending writes will be checked again.',
        'OAASettlement',
      );
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.recover();
    }, delay).unref();
  }
  close() {
    this.stopResets();
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const ticket of this.held.values()) this.store.accountingReadbacks.delete(ticket.run);
    this.held.clear();
    for (const ticket of this.admissions.values())
      this.store.accountingReadbacks.delete(ticket.issue.runId);
    this.admissions.clear();
  }
}
