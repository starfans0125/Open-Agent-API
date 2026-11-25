import { randomUUID } from 'node:crypto';
import { terminal, type RunStatus } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { isWriteUnavailable } from '../store/checkpoint.js';
import { UnconfirmedRunCommit } from '../store/run-creation.js';
import { withSavepoint } from '../store/savepoint.js';
import type { Store } from '../store/store.js';
import type { AccountKeyPolicy } from './key-types.js';
import type { KeyUsage } from './key-usage.js';

const RECOVERY_PAGE = 64;
const pendingTerminal = `SELECT p.*,s.status,s.total_tokens,CAST(p.rowid AS TEXT) AS recovery_ordinal
  FROM api_key_pending_runs p
  JOIN run_summaries s ON s.run_id=p.run_id AND s.owner=p.owner
  WHERE s.status IN ('completed','failed','cancelled','incomplete','interrupted')`;

type Settlement = {
  keyId: string;
  owner: string;
  run: string;
  total: number;
  status: RunStatus;
  pending: string | null;
  prior: string | null;
  tokens: string;
  minimumRuns: number;
  minimumTokens: number;
};
type HeldSettlement = Settlement & { issue: UnconfirmedRunCommit };

export class KeyAccounting {
  private timer?: NodeJS.Timeout;
  private warned = false;
  private recoveryAfter = '0';
  private retrySweep = false;
  private readonly held = new Map<string, HeldSettlement>();
  constructor(
    private store: Store,
    private usage: KeyUsage,
    private accounts: ReadonlyMap<string, string>,
    private platform: () => AccountKeyPolicy | undefined,
  ) {}

  stage(keyId: string | undefined, owner: string, run: string, agent?: string) {
    if (!keyId) return;
    this.requireSettled(keyId, owner);
    const account = this.accounts.get(keyId);
    if (account && agent !== undefined) this.platform()?.beginRun(account, run, agent);
    return this.usage.stageBegin(keyId, owner, run);
  }
  begin(...args: Parameters<KeyAccounting['stage']>): void {
    withSavepoint(this.store.db, () => this.stage(...args))?.();
  }
  rejoin(keyId: string | undefined, run: string): void {
    if (!keyId) return;
    withSavepoint(this.store.db, () => this.stageRejoin(keyId, run))?.();
  }
  stageRejoin(keyId: string | undefined, run: string) {
    if (!keyId) return;
    this.requireSettled(keyId);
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
        this.schedule(5000);
        return;
      }
      if (!pending) throw error;
      this.schedule(5000);
    }
  }
  private requireSettled(keyId: string, owner?: string) {
    const held = this.held.get(keyId);
    if (held && (owner === undefined || held.owner === owner)) throw held.issue;
  }
  private witness(run: string, keyId: string) {
    return this.store
      .prepare(
        `SELECT
         (SELECT json_array(owner,key_id) FROM api_key_pending_runs WHERE run_id=$run) AS pending,
         (SELECT json_array(key_id,tokens,settlement) FROM api_key_run_tokens WHERE run_id=$run) AS tokens,
         (SELECT json_array(owner,used_runs,used_tokens) FROM api_key_usage WHERE key_id=$keyId) AS usage`,
      )
      .get({ run, keyId }) as {
      pending: string | null;
      tokens: string | null;
      usage: string | null;
    };
  }
  private inspect(ticket: Settlement): 'committed' | 'absent' | 'unknown' {
    try {
      if (this.store.db.isTransaction) return 'unknown';
      const current = this.witness(ticket.run, ticket.keyId);
      if (current.pending === null && current.tokens === ticket.tokens) {
        const [owner, runs, tokens] = current.usage
          ? (JSON.parse(current.usage) as [string, number, number])
          : [ticket.owner, 0, 0];
        if (owner !== ticket.owner || runs < ticket.minimumRuns || tokens < ticket.minimumTokens)
          return 'unknown';
        this.usage.confirmSettlement(ticket.keyId, ticket.run, runs, tokens);
        return 'committed';
      }
      if (current.pending === ticket.pending && current.tokens === ticket.prior) return 'absent';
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
    let publish: () => void;
    try {
      publish = withSavepoint(this.store.db, () => {
        const usage = Math.max(0, Math.floor(total));
        const receipt = done && outermost ? randomUUID() : undefined;
        const old = receipt ? this.witness(run, keyId) : undefined;
        if (old?.pending && old.pending !== JSON.stringify([owner, keyId]))
          throw new Fault('persistence_failed', 'Run accounting belongs to a different key.', 500);
        const beforeUsage = old?.usage
          ? (JSON.parse(old.usage) as [string, number, number])
          : undefined;
        if (beforeUsage && beforeUsage[0] !== owner)
          throw new Fault('persistence_failed', 'Key usage belongs to a different owner.', 500);
        if (done && this.accounts.has(keyId)) this.platform()?.settleRun(run, status, usage);
        const update = this.usage.stageFinish(keyId, owner, run, total, receipt);
        if (done) {
          this.store
            .prepare('DELETE FROM api_key_pending_runs WHERE run_id=? AND owner=? AND key_id=?')
            .run(run, owner, keyId);
          if (receipt && old) {
            const previous = old.tokens
              ? (JSON.parse(old.tokens) as [string, number, string | null])
              : undefined;
            ticket = {
              keyId,
              owner,
              run,
              total,
              status,
              pending: old.pending,
              prior: old.tokens,
              tokens: JSON.stringify([keyId, Math.max(usage, previous?.[1] ?? 0), receipt]),
              minimumRuns: beforeUsage?.[1] ?? 0,
              minimumTokens: (beforeUsage?.[2] ?? 0) + Math.max(0, usage - (previous?.[1] ?? 0)),
            };
          }
        }
        return update;
      });
    } catch (error) {
      if (!ticket || this.store.db.isTransaction || !isWriteUnavailable(error)) throw error;
      const seen = this.inspect(ticket);
      if (seen === 'committed') return;
      if (seen === 'absent' && ticket.pending !== null) throw error;
      const issue = new UnconfirmedRunCommit(run);
      this.held.set(keyId, { ...ticket, issue });
      this.store.accountingReadbacks.add(run);
      this.schedule(5000);
      throw issue;
    }
    publish();
  }
  recover(): void {
    try {
      for (let n = Math.min(this.held.size, RECOVERY_PAGE); n > 0; n--) {
        const [key, ticket] = this.held.entries().next().value!;
        const seen = this.inspect(ticket);
        this.held.delete(key);
        if (seen === 'unknown') this.held.set(key, ticket);
        else if (seen === 'absent' && ticket.pending === null) {
          try {
            this.settle(key, ticket.owner, ticket.run, ticket.total, ticket.status);
          } catch {
            if (!this.held.has(key)) this.held.set(key, ticket);
          }
        }
        if (!this.held.has(key)) this.store.accountingReadbacks.delete(ticket.run);
      }
      // Only admissions in the journal are recoverable. Never estimate old, possibly reset usage.
      const rows = this.store
        .prepare(pendingTerminal + ' AND p.rowid>CAST(? AS INTEGER) ORDER BY p.rowid LIMIT ?')
        .all(this.recoveryAfter, RECOVERY_PAGE);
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
    if (this.retrySweep || this.held.size) this.schedule(5000);
    else this.warned = false;
    this.retrySweep = false;
  }
  beforeReset(owner: string, keyId: string): void {
    this.requireSettled(keyId, owner);
    // A delayed pre-reset charge must not appear in the freshly reset totals.
    for (;;) {
      const rows = this.store
        .prepare(pendingTerminal + ' AND p.owner=? AND p.key_id=? ORDER BY p.rowid LIMIT 64')
        .all(owner, keyId);
      for (const r of rows)
        this.settle(keyId, owner, String(r.run_id), Number(r.total_tokens), r.status as RunStatus);
      if (rows.length < 64) return;
    }
  }
  private schedule(delay: number) {
    if (this.timer) return;
    if (delay && !this.warned) {
      this.warned = true;
      process.emitWarning(
        'Run accounting could not commit; pending settlements will be retried.',
        'OAASettlement',
      );
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.recover();
    }, delay).unref();
  }
  close() {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const ticket of this.held.values()) this.store.accountingReadbacks.delete(ticket.run);
    this.held.clear();
  }
}
