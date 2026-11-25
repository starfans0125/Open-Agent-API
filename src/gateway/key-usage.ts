/**
 * 密钥用量记账：已用 token 与运行次数（持久化在 api_key_usage），以及进行中的运行（只在内存）。
 *
 * 一个运行可能多次收尾（中断、恢复后再结束），每次带来的是它的累计 token。api_key_run_tokens
 * 记住每个运行已经计入密钥的数，只累加差额，所以同一运行的 token 只计一次。
 */
import { LEGACY_SUBJECT, type Principal } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { startupRunIds } from '../store/recovery-candidates.js';
import { withSavepoint } from '../store/savepoint.js';
import type { Store } from '../store/store.js';

export type KeyUsageView = { usedTokens: number; usedRuns: number; activeRuns: number };
type CountedRun = { keyId: string; tokens: number; receipt: string | null };

function seedLegacyUsage(store: Store): void {
  const incomplete = () =>
    new Fault(
      'persistence_failed',
      'Could not verify the legacy run usage needed for upgrade.',
      500,
    );
  // Only accounting evidence is needed. A damaged output cannot erase a known prior charge.
  const read = store.prepare(`SELECT owner,subject,status,CASE WHEN json_valid(payload) THEN
    CASE WHEN json_type(payload,'$.checkpoint')='object'
      AND coalesce(json_type(payload,'$.usage'),'null') IN ('object','null') THEN json_extract(payload,
      '$.id','$.owner','$.subject','$.status','$.checkpoint.keyId','$.usage.total_tokens') END
    END AS evidence FROM runs WHERE id=?`);
  const insert = store.prepare(
    'INSERT INTO api_key_run_tokens(run_id,key_id,tokens) VALUES(?,?,?)',
  );
  for (const id of startupRunIds(store, ['interrupted'])) {
    const row = read.get(id);
    if (!row || typeof row.evidence !== 'string') throw incomplete();
    const [savedId, owner, subject, status, keyId, usage] = JSON.parse(row.evidence) as unknown[];
    if (
      id !== savedId ||
      owner !== row.owner ||
      status !== 'interrupted' ||
      status !== row.status ||
      (subject != null && subject !== (row.subject ?? LEGACY_SUBJECT)) ||
      (keyId != null && typeof keyId !== 'string') ||
      (usage != null && (typeof usage !== 'number' || !Number.isSafeInteger(Math.floor(usage))))
    )
      throw incomplete();
    const tokens = typeof usage === 'number' ? Math.max(0, Math.floor(usage)) : 0;
    if (
      typeof keyId === 'string' &&
      keyId &&
      tokens &&
      Number(insert.run(id, keyId, tokens).changes) !== 1
    )
      throw incomplete();
  }
}

function installUsageCatalog(store: Store): void {
  const { db } = store;
  // The legacy token table itself is the completion marker. Publish it only with the entire seed.
  withSavepoint(db, () => {
    const seeded = !!db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='api_key_run_tokens'")
      .get();
    db.exec(
      'CREATE TABLE IF NOT EXISTS api_key_usage(key_id TEXT PRIMARY KEY,owner TEXT NOT NULL,used_tokens INTEGER NOT NULL DEFAULT 0,used_runs INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS api_key_run_tokens(run_id TEXT PRIMARY KEY,key_id TEXT NOT NULL,tokens INTEGER NOT NULL,settlement TEXT)',
    );
    if (
      !db
        .prepare('PRAGMA table_info(api_key_run_tokens)')
        .all()
        .some((c) => c.name === 'settlement')
    )
      db.exec('ALTER TABLE api_key_run_tokens ADD COLUMN settlement TEXT');
    db.exec(
      'CREATE TABLE IF NOT EXISTS api_key_pending_runs(run_id TEXT PRIMARY KEY,owner TEXT NOT NULL,key_id TEXT NOT NULL)',
    );
    // Those older interruptions already charged their cumulative usage. Only a later delta is new.
    if (!seeded) seedLegacyUsage(store);
  });
}

export class KeyUsage {
  private usageCache = new Map<string, { usedTokens: number; usedRuns: number }>();
  private activeByKey = new Map<string, Set<string>>();
  constructor(private readonly store: Store) {
    installUsageCatalog(store);
    for (const row of this.store
      .prepare('SELECT key_id,used_tokens,used_runs FROM api_key_usage')
      .all()) {
      this.usageCache.set(String(row.key_id), {
        usedTokens: Number(row.used_tokens ?? 0),
        usedRuns: Number(row.used_runs ?? 0),
      });
    }
  }
  keyUsage(keyId: string | undefined): KeyUsageView {
    if (!keyId) return { usedTokens: 0, usedRuns: 0, activeRuns: 0 };
    const cached = this.usageCache.get(keyId) ?? { usedTokens: 0, usedRuns: 0 };
    const activeRuns = this.activeByKey.get(keyId)?.size ?? 0;
    return { ...cached, activeRuns };
  }
  /**
   * The key's own quota (concurrency, token budget, run count). `resuming` is a run of this key
   * that is resumed: it is not counted among the active runs, and it has already been counted
   * among the used runs, so the run count refuses it only when more runs than allowed were used.
   */
  checkQuota(p: Principal, resuming?: string): void {
    if (!p.quota || !p.keyId) return;
    const usage = this.keyUsage(p.keyId);
    const active = this.activeByKey.get(p.keyId);
    const activeRuns =
      resuming !== undefined && active?.has(resuming) ? usage.activeRuns - 1 : usage.activeRuns;
    const usedRuns = resuming !== undefined ? usage.usedRuns - 1 : usage.usedRuns;
    if (p.quota.maxConcurrentRuns !== undefined && activeRuns >= p.quota.maxConcurrentRuns) {
      throw new Fault(
        'key_concurrency_limit',
        `API key concurrent run limit (${p.quota.maxConcurrentRuns}) reached.`,
        429,
      );
    }
    if (p.quota.maxTotalTokens !== undefined && usage.usedTokens >= p.quota.maxTotalTokens) {
      throw new Fault(
        'token_quota_exceeded',
        `API key token budget (${p.quota.maxTotalTokens}) exhausted.`,
        429,
      );
    }
    if (p.quota.maxRuns !== undefined && usedRuns >= p.quota.maxRuns) {
      throw new Fault(
        'run_quota_exceeded',
        `API key run quota (${p.quota.maxRuns}) exhausted.`,
        429,
      );
    }
  }
  stageBegin(keyId: string, owner: string, runId: string): (() => void) | undefined {
    if (this.activeByKey.get(keyId)?.has(runId)) return;
    this.markPending(keyId, runId);
    const row = this.store
      .prepare(
        'INSERT INTO api_key_usage(key_id,owner,used_tokens,used_runs,updated_at) VALUES(?,?,0,1,?) ON CONFLICT(key_id) DO UPDATE SET used_runs=api_key_usage.used_runs+1,updated_at=excluded.updated_at RETURNING used_tokens,used_runs',
      )
      .get(keyId, owner, Date.now())!;
    return () => {
      this.usageCache.set(keyId, {
        usedRuns: Number(row.used_runs),
        usedTokens: Number(row.used_tokens),
      });
      this.rejoin(keyId, runId);
    };
  }
  markPending(keyId: string, runId: string) {
    this.store
      .prepare('INSERT OR IGNORE INTO api_key_pending_runs SELECT id,owner,? FROM runs WHERE id=?')
      .run(keyId, runId);
  }
  /** Counts a resumed or re-queued run as active again; its run was counted when it started. */
  rejoin(keyId: string, runId: string): void {
    let active = this.activeByKey.get(keyId);
    if (!active) {
      active = new Set();
      this.activeByKey.set(keyId, active);
    }
    active.add(runId);
  }
  private releaseRun(keyId: string, runId: string): void {
    const active = this.activeByKey.get(keyId);
    if (!active) return;
    active.delete(runId);
    if (!active.size) this.activeByKey.delete(keyId);
  }
  /** `totalTokens` is the run's cumulative usage; only what was not counted before is added. */
  stageFinish(
    keyId: string,
    owner: string,
    runId: string,
    totalTokens: number,
    settlement?: { id: string; previous: CountedRun | null },
  ): () => void {
    const release = () => this.releaseRun(keyId, runId);
    const total = Math.max(0, Math.floor(totalTokens));
    const previous = settlement
      ? settlement.previous
      : (this.store
          .prepare(
            'SELECT key_id AS keyId,tokens,settlement AS receipt FROM api_key_run_tokens WHERE run_id=?',
          )
          .get(runId) as CountedRun | undefined);
    if (previous && previous.keyId !== keyId)
      throw new Fault('persistence_failed', 'Run usage belongs to a different key.', 500);
    const counted = previous?.tokens ?? 0;
    const delta = total - counted;
    if (delta > 0 || settlement) {
      // A terminal settlement already read this row under the same savepoint.
      // Require that exact prior token record rather than fetching it again.
      const tokens = Math.max(total, counted);
      const receipt = settlement?.id ?? null;
      const changed = previous
        ? this.store
            .prepare(
              `UPDATE api_key_run_tokens SET tokens=?,settlement=?
               WHERE run_id=? AND key_id=? AND tokens=? AND settlement IS ?`,
            )
            .run(tokens, receipt, runId, keyId, previous.tokens, previous.receipt)
        : this.store
            .prepare(
              `INSERT INTO api_key_run_tokens(run_id,key_id,tokens,settlement) VALUES(?,?,?,?)
               ON CONFLICT(run_id) DO NOTHING`,
            )
            .run(runId, keyId, tokens, receipt);
      if (!changed.changes)
        throw new Fault('persistence_failed', 'Run usage changed before settlement.', 500);
    }
    if (delta <= 0) return release;
    const totals = this.store
      .prepare(
        'INSERT INTO api_key_usage(key_id,owner,used_tokens,used_runs,updated_at) VALUES(?,?,?,0,?) ON CONFLICT(key_id) DO UPDATE SET used_tokens=api_key_usage.used_tokens+excluded.used_tokens,updated_at=excluded.updated_at RETURNING used_tokens,used_runs',
      )
      .get(keyId, owner, delta, Date.now())!;
    return () => {
      this.usageCache.set(keyId, {
        usedRuns: Number(totals.used_runs),
        usedTokens: Number(totals.used_tokens),
      });
      release();
    };
  }
  confirmSettlement(keyId: string, runId: string, usedRuns: number, usedTokens: number) {
    this.usageCache.set(keyId, { usedRuns, usedTokens });
    this.releaseRun(keyId, runId);
  }
  reset(keyId: string, owner: string): void {
    this.store
      .prepare(
        'INSERT INTO api_key_usage(key_id,owner,used_tokens,used_runs,updated_at) VALUES(?,?,0,0,?) ON CONFLICT(key_id) DO UPDATE SET used_tokens=0,used_runs=0,updated_at=excluded.updated_at',
      )
      .run(keyId, owner, Date.now());
    this.usageCache.set(keyId, { usedTokens: 0, usedRuns: 0 });
  }
}
