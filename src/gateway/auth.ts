import { randomBytes } from 'node:crypto';
import type { ConnectionDefaults } from '../core/agent-access.js';
import type { GatewayConfig } from '../config/config.js';
import type {
  KeyQuota,
  NodeCredential,
  NodePolicy,
  NodePolicyState,
  Principal,
  Run,
} from '../core/contracts.js';
import {
  allowedExecution,
  executionPermits,
  keyQuotaSchema,
  nodePolicySchema,
  type ExecutionLevel,
} from '../core/contracts.js';
import { Store } from '../store/store.js';
import { KeyAccounting } from './key-accounting.js';
import { Fault, id, safeEqual, secret, sha } from '../core/util.js';
import { permits } from '../fabric/network.js';
import { KeyUsage, type KeyUsageView } from './key-usage.js';
import { generateApiKey, invalidKey, missingKey } from './api-key.js';
import { prepareKeyQuota } from './key-quota.js';
import { KeyRateLimits } from './key-rate-limits.js';
import { assertMayManageKey } from './key-guard.js';
import { KeyRevocations } from './key-revocation.js';
import { KeyIssuance } from './key-issuance.js';
import { NodeEnrollment } from './node-enrollment.js';

import type { StoredKey, AccountKeyView, AccountKeyPolicy } from './key-types.js';
export type { AccountKeyView, AccountKeyPolicy } from './key-types.js';
const accountScope = (owner: string, accountId: string) => JSON.stringify([owner, accountId]);
type IndexedKey = { key: StoredKey; order: bigint };
export class Auth {
  private platform?: AccountKeyPolicy;
  /** Historical key id -> account id, even after revocation, for settlement. */
  private accountOfKey = new Map<string, string>();
  /** Live keys only, with their persistent issuance order per owner and account. */
  private keysOfAccount = new Map<string, Map<string, IndexedKey>>();
  private configured: { principal: Principal; token: string; hash: string }[] = [];
  private configuredByHash = new Map<string, { principal: Principal; token: string }>();
  private managedByHash = new Map<string, StoredKey>();
  private readonly rates = new KeyRateLimits();
  private readonly revocations: KeyRevocations;
  private readonly issuance: KeyIssuance;
  private readonly enrollment: NodeEnrollment;
  private readonly usage: KeyUsage;
  readonly accounting: KeyAccounting;
  constructor(readonly store: Store) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS api_keys(id TEXT PRIMARY KEY,owner TEXT NOT NULL,payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS node_credentials(id TEXT PRIMARY KEY,owner TEXT NOT NULL,payload TEXT NOT NULL)',
    );
    this.usage = new KeyUsage(store);
    this.accounting = new KeyAccounting(store, this.usage, this.accountOfKey, () => this.platform);
    this.revocations = new KeyRevocations(store, (key) => this.dropManagedKey(key));
    this.issuance = new KeyIssuance(store, (key, order) => this.indexKey(key, order));
    this.enrollment = new NodeEnrollment(store);
    this.reloadManagedKeys();
  }
  private reloadManagedKeys(): void {
    for (const row of this.store
      .prepare('SELECT payload,CAST(rowid AS TEXT) AS key_order FROM api_keys ORDER BY rowid')
      .iterate())
      this.indexKey(JSON.parse(String(row.payload)) as StoredKey, BigInt(String(row.key_order)));
  }
  private indexKey(key: StoredKey, order: bigint): void {
    if (key.accountId) this.accountOfKey.set(key.id, key.accountId);
    if (key.revoked) return;
    this.managedByHash.set(key.hash, key);
    if (!key.accountId) return;
    const scope = accountScope(key.owner, key.accountId);
    let keys = this.keysOfAccount.get(scope);
    if (!keys) {
      keys = new Map();
      this.keysOfAccount.set(scope, keys);
    }
    keys.set(key.id, { key, order });
  }
  /** Enables account keys; without it they are refused like unknown keys. */
  attachPlatform(policy: AccountKeyPolicy): void {
    this.platform = policy;
  }
  async load(config: GatewayConfig): Promise<void> {
    for (const key of config.keys) {
      const token = await secret(key);
      const principal: Principal = {
        owner: key.owner,
        name: key.name,
        agents: key.agents,
        scopes: key.scopes,
        keyId: `config:${key.name}`,
        ...(key.quota ? { quota: key.quota } : {}),
        ...(key.dataScope ? { dataScope: key.dataScope } : {}),
        ...(key.execution ? { execution: key.execution } : {}),
      };
      const hash = sha(token);
      this.configured.push({ principal, token, hash });
      this.configuredByHash.set(hash, { principal, token });
    }
  }
  authenticate(header: string | undefined): Principal {
    const { principal, hash } = this.verifyHeader(header);
    this.rates.consume(hash, principal.quota?.rpm ?? 600);
    return principal;
  }
  revalidate(header: string | undefined): Principal {
    return this.verifyHeader(header).principal;
  }
  private verifyHeader(header: string | undefined): { principal: Principal; hash: string } {
    if (!header?.startsWith('Bearer ') || header.length > 1000) throw missingKey();
    const value = header.slice(7);
    const hash = sha(value);
    const cfg = this.configuredByHash.get(hash);
    if (cfg && safeEqual(cfg.token, value)) {
      if (cfg.principal.quota?.expiresAt && Date.now() >= cfg.principal.quota.expiresAt) {
        throw new Fault('key_expired', 'API key has expired.', 401);
      }
      return { principal: cfg.principal, hash };
    }
    const managed = this.managedByHash.get(hash);
    if (managed && !managed.revoked && safeEqual(managed.hash, hash)) {
      this.revocations.requireConfirmed(managed.id);
      if (managed.quota?.expiresAt && Date.now() >= managed.quota.expiresAt) {
        throw new Fault('key_expired', 'API key has expired.', 401);
      }
      if (managed.accountId)
        return { principal: this.accountPrincipal(managed, managed.accountId), hash };
      return {
        principal: {
          owner: managed.owner,
          name: managed.name,
          agents: managed.agents,
          scopes: managed.scopes,
          keyId: managed.id,
          ...(managed.quota ? { quota: managed.quota } : {}),
          ...(managed.dataScope ? { dataScope: managed.dataScope } : {}),
          ...(managed.execution ? { execution: managed.execution } : {}),
          ...(managed.connection ? { connection: managed.connection } : {}),
          ...(managed.connection?.audience === 'external' ? { externalCaller: true } : {}),
        },
        hash,
      };
    }
    throw invalidKey();
  }
  private accountPrincipal(key: StoredKey, accountId: string): Principal {
    const platform = this.platform;
    if (!platform) throw invalidKey();
    platform.assertActive(accountId);
    return {
      owner: key.owner,
      name: key.name,
      agents: platform.agents(),
      scopes: ['invoke', 'read', 'files'],
      keyId: key.id,
      subject: `acct:${accountId}`,
      accountId,
      execution: platform.execution,
      hostAgents: platform.hostAgents(),
      quota: platform.quota,
    };
  }
  keyUsage(keyId: string | undefined): KeyUsageView {
    return this.usage.keyUsage(keyId);
  }
  checkQuotaForRun(p: Principal, agent?: string): void {
    this.revocations.requireConfirmed(p.keyId);
    this.accounting.assertQuotaWritable(p.keyId);
    if (p.quota?.expiresAt && Date.now() >= p.quota.expiresAt) {
      throw new Fault('key_expired', 'API key has expired.', 401);
    }
    if (p.accountId && agent !== undefined) this.platform?.checkRun(p.accountId, agent);
    this.usage.checkQuota(p);
  }
  beginKeyRun(...args: Parameters<KeyAccounting['begin']>) {
    this.accounting.begin(...args);
  }
  stageKeyRun(...args: Parameters<KeyAccounting['stage']>) {
    this.revocations.requireConfirmed(args[0]);
    return this.accounting.stage(...args);
  }
  holdKeyRun(...args: Parameters<KeyAccounting['holdAdmission']>) {
    this.accounting.holdAdmission(...args);
  }
  rejoinKeyRun(...args: Parameters<KeyAccounting['rejoin']>) {
    this.accounting.rejoin(...args);
  }
  stageRejoinKeyRun(...args: Parameters<KeyAccounting['stageRejoin']>) {
    this.revocations.requireConfirmed(args[0]);
    return this.accounting.stageRejoin(...args);
  }
  /**
   * Before an interrupted run is resumed: the run's own key must still be allowed to run it, under
   * the same rules as a new submission (expiry, revocation, account status, the agent still
   * granted, balance, quota). `principal` is whoever resumes it; when that is another key (the
   * owner's admin key in the console), the run's key is looked up and checked instead.
   */
  checkResume(
    principal: Principal,
    run: { id: string; owner: string; agentId: string; keyId?: string },
  ): void {
    const keyId = run.keyId;
    if (!keyId) return;
    this.revocations.requireConfirmed(keyId);
    const own = principal.keyId === keyId ? principal : this.principalOfKey(keyId, run.owner);
    this.accounting.checkInterruptedResume(own, run, own === principal);
  }
  prepareQueuedRecovery(p: Principal, run: Run): { principal: Principal; attach: () => void } {
    const keyId = run.checkpoint.keyId;
    if (!keyId || keyId !== p.keyId)
      throw new Fault(
        'scope_denied',
        'Only the original API key may start this queued response.',
        403,
      );
    const principal = this.refreshPrincipal(p);
    return { principal, attach: this.accounting.prepareQueuedRecovery(principal, run, keyId) };
  }
  refreshPrincipal(principal: Principal): Principal {
    if (!principal.keyId) throw new Fault('scope_denied', 'A persistent key is required.', 403);
    const current = this.principalOfKey(principal.keyId, principal.owner);
    if (current.quota?.expiresAt && Date.now() >= current.quota.expiresAt)
      throw new Fault('key_expired', 'API key has expired.', 401);
    return current;
  }
  /** The principal a key authenticates as, for a key other than the caller's. */
  private principalOfKey(keyId: string, owner: string): Principal {
    const cfg = this.configured.find(
      (k) => k.principal.keyId === keyId && k.principal.owner === owner,
    );
    if (cfg) return cfg.principal;
    this.issuance.requireConfirmed(keyId);
    this.revocations.requireConfirmed(keyId);
    const row = this.store.db
      .prepare('SELECT payload FROM api_keys WHERE id=? AND owner=?')
      .get(keyId, owner);
    const key = row ? (JSON.parse(row.payload as string) as StoredKey) : undefined;
    if (!key || key.revoked)
      throw new Fault('run_key_inactive', "The response's API key was revoked or removed.", 409);
    if (!key.accountId)
      return {
        owner: key.owner,
        name: key.name,
        agents: key.agents,
        scopes: key.scopes,
        keyId: key.id,
        ...(key.execution ? { execution: key.execution } : {}),
        ...(key.dataScope ? { dataScope: key.dataScope } : {}),
        ...(key.connection ? { connection: key.connection } : {}),
        ...(key.quota ? { quota: key.quota } : {}),
      };
    if (!this.platform)
      throw new Fault('run_key_inactive', "The response's API key was revoked or removed.", 409);
    try {
      return this.accountPrincipal(key, key.accountId);
    } catch (error) {
      if (error instanceof Fault && error.code === 'unauthorized')
        throw new Fault('run_key_inactive', "The response's account no longer exists.", 409);
      throw error;
    }
  }
  finishKeyRun(...args: Parameters<KeyAccounting['finish']>) {
    this.accounting.finish(...args);
  }
  require(p: Principal, scope: string): void {
    if (!p.scopes.includes('admin') && !p.scopes.includes(scope))
      throw new Fault('scope_denied', `The API key needs ${scope} scope.`, 403);
  }
  requireNodeAdmin(p: Principal): void {
    this.require(p, 'admin');
    if (!p.agents.includes('*'))
      throw new Fault(
        'scope_denied',
        'Node lifecycle management requires an owner-wide admin key.',
        403,
      );
  }
  list(p: Principal): Record<string, unknown>[] {
    this.require(p, 'admin');
    const keys = this.store.db
      .prepare(
        `SELECT k.payload,u.used_tokens,u.used_runs FROM api_keys k
        LEFT JOIN api_key_usage u ON u.key_id=k.id WHERE k.owner=?`,
      )
      .all(p.owner)
      .flatMap((row) => {
        const stored = JSON.parse(row.payload as string) as StoredKey;
        // Account keys are managed separately; revoked keys are not listed.
        if (stored.accountId || stored.revoked || this.issuance.isPending(stored.id)) return [];
        const { hash, ...key } = this.managedByHash.get(stored.hash) ?? stored;
        return [{ ...key, managed: true, usage: this.usage.listedUsage(key.id, row) }];
      });
    return [
      ...this.configured
        .filter((k) => k.principal.owner === p.owner)
        .map((k) => {
          const cid = k.principal.keyId ?? `config:${k.principal.name}`;
          return {
            ...k.principal,
            id: cid,
            managed: false,
            revoked: false,
            usage: this.keyUsage(cid),
          };
        }),
      ...keys,
    ];
  }
  create(
    p: Principal,
    name: string,
    agents: string[],
    scopes: string[],
    quota?: KeyQuota,
    dataScope?: 'own' | 'owner',
    execution: ExecutionLevel = 'host',
    connection?: ConnectionDefaults,
    localConnectionId?: string,
  ): Record<string, unknown> {
    this.require(p, 'admin');
    if (
      connection?.audience === 'external' &&
      (execution === 'host' ||
        dataScope === 'owner' ||
        scopes.some((scope) => scope === 'admin' || scope === 'billing'))
    )
      throw new Fault(
        'scope_denied',
        'External keys cannot grant unrestricted host execution, owner-wide data, or administration.',
        403,
      );
    if (agents.some((a) => !permits(p.agents, a)))
      throw new Fault('scope_denied', 'Cannot grant agents outside the current key scope.', 403);
    if (Object.keys(connection?.models ?? {}).some((agent) => !permits(agents, agent)))
      throw new Fault(
        'scope_denied',
        'Connection defaults must refer only to agents granted by this key.',
        403,
      );
    if (!executionPermits(allowedExecution(p), execution))
      throw new Fault('scope_denied', 'Cannot grant an execution level above your own.', 403);
    const token = generateApiKey();
    const key: StoredKey = {
      id: id('key'),
      owner: p.owner,
      name,
      agents,
      scopes,
      hash: sha(token),
      revoked: false,
      createdAt: Date.now(),
      ...(connection ? { connection } : {}),
      ...(localConnectionId ? { localConnectionId } : {}),
      ...(quota ? { quota } : {}),
      ...(dataScope === 'owner' ? { dataScope } : {}),
      execution,
    };
    this.issuance.issue(key);
    return {
      id: key.id,
      name,
      agents,
      scopes,
      token,
      data_scope: key.dataScope ?? 'own',
      execution,
      ...(quota ? { quota } : {}),
    };
  }
  /** Live keys of one developer-platform account, newest first (no secrets, deleted ones omitted). */
  accountKeys(owner: string, accountId: string): AccountKeyView[] {
    return [...(this.keysOfAccount.get(accountScope(owner, accountId))?.values() ?? [])]
      .sort((a, b) => (a.order === b.order ? 0 : a.order > b.order ? -1 : 1))
      .map(({ key }) => ({
        id: key.id,
        name: key.name,
        createdAt: key.createdAt,
        revoked: key.revoked,
        usage: this.keyUsage(key.id),
      }));
  }
  /** Creates an account key; `limit` counts the account's live (undeleted) keys. */
  createAccountKey(
    owner: string,
    accountId: string,
    name: string,
    limit: number,
  ): AccountKeyView & { token: string } {
    const scope = accountScope(owner, accountId);
    if ((this.keysOfAccount.get(scope)?.size ?? 0) + this.issuance.reservedSlots(scope) >= limit)
      throw new Fault('key_limit_reached', `An account may hold at most ${limit} keys.`, 409);
    const token = generateApiKey();
    const key: StoredKey = {
      id: id('key'),
      owner,
      name,
      // Account principals take agents, scopes, execution and quota from the platform at
      // authentication time; these stored values are never used to authorize.
      agents: [],
      scopes: ['invoke', 'read', 'files'],
      hash: sha(token),
      revoked: false,
      createdAt: Date.now(),
      execution: 'workspace',
      accountId,
    };
    this.issuance.issue(key, scope);
    return {
      id: key.id,
      name,
      createdAt: key.createdAt,
      revoked: false,
      usage: this.keyUsage(undefined),
      token,
    };
  }
  revokeAccountKey(owner: string, accountId: string, keyId: string): void {
    const record = this.revocations.readKey(owner, keyId);
    if (!record || record.key.accountId !== accountId)
      throw new Fault('key_not_found', 'API key was not found for this account.', 404);
    this.issuance.requireConfirmed(keyId);
    this.revocations.revoke(record);
  }
  updateQuota(p: Principal, keyId: string, quota: KeyQuota | undefined): Record<string, unknown> {
    this.require(p, 'admin');
    const stage = this.quotaUpdate(p, keyId, quota, false);
    this.accounting.assertQuotaWritable(keyId);
    stage()();
    return this.quotaResult(keyId, quota);
  }
  async resetQuota(p: Principal, keyId: string, quota: KeyQuota | undefined, check: () => void) {
    this.require(p, 'admin');
    const usage = await this.accounting.resetQuota(p.owner, keyId, () => {
      check();
      return this.quotaUpdate(p, keyId, quota, true);
    });
    return this.quotaResult(keyId, quota, usage);
  }
  private quotaUpdate(p: Principal, keyId: string, quota: KeyQuota | undefined, active: boolean) {
    const stage = prepareKeyQuota(
      this.store,
      this.configured,
      this.managedByHash,
      p,
      keyId,
      quota,
      active,
    );
    this.revocations.requireConfirmed(keyId);
    this.issuance.requireConfirmed(keyId);
    return stage;
  }
  private quotaResult(keyId: string, quota: KeyQuota | undefined, usage = this.keyUsage(keyId)) {
    return {
      id: keyId,
      quota: quota && Object.keys(quota).length ? quota : null,
      usage,
    };
  }
  revoke(p: Principal, keyId: string): void {
    this.require(p, 'admin');
    const record = this.revocations.readKey(p.owner, keyId);
    if (!record) throw new Fault('key_not_found', 'Only generated keys can be revoked here.', 404);
    assertMayManageKey(p, keyId, record.key.agents, record.key.accountId);
    this.issuance.requireConfirmed(keyId);
    this.revocations.revoke(record);
  }
  private dropManagedKey({ id, hash, owner, accountId }: StoredKey): void {
    const dropped = this.managedByHash.get(hash)?.id === id && this.managedByHash.delete(hash);
    if (!this.managedByHash.has(hash) && !this.configuredByHash.has(hash)) this.rates.forget(hash);
    const scope = accountId && accountScope(owner, accountId);
    const keys = scope ? this.keysOfAccount.get(scope) : undefined;
    const released = keys?.delete(id);
    if (scope && keys?.size === 0) this.keysOfAccount.delete(scope);
    if (dropped || released) this.store.authorizationChanged(owner);
  }
  close(): void {
    this.enrollment.close();
    this.issuance.close();
    this.revocations.close();
    this.rates.close();
    this.accounting.close();
  }
  enroll(
    p: Principal,
    nodeId: string,
    agents: string[],
    capabilities: string[],
  ): { credential: NodeCredential; token: string } {
    this.require(p, 'admin');
    if (agents.some((a) => !permits(p.agents, a)))
      throw new Fault('scope_denied', 'Cannot grant agents outside this key scope.', 403);
    const token = `oan_${randomBytes(32).toString('base64url')}`;
    const credential: NodeCredential = {
      nodeId,
      owner: p.owner,
      agents,
      capabilities,
      token: `sha256:${sha(token)}`,
    };
    this.enrollment.enroll(credential);
    return { credential, token };
  }
  attachNodeRegistry(registry: Parameters<NodeEnrollment['attach']>[0]): void {
    this.enrollment.attach(registry);
  }
  prepareClose(): void {
    this.enrollment.close();
    this.accounting.stopResets();
  }
  nodeCredentials(): NodeCredential[] {
    return this.store.db
      .prepare('SELECT payload FROM node_credentials')
      .all()
      .map((r) => JSON.parse(r.payload as string));
  }
  nodePolicies(): NodePolicy[] {
    return this.store.db
      .prepare('SELECT node_id,owner,payload FROM node_policies')
      .all()
      .map((r) => {
        const policy = nodePolicySchema.parse(JSON.parse(String(r.payload)));
        if (policy.nodeId !== r.node_id || policy.owner !== r.owner)
          throw new Fault(
            'node_policy_integrity',
            'Node policy identity does not match its record.',
            500,
          );
        return policy;
      });
  }
  setNodePolicy(
    p: Principal,
    credential: NodeCredential,
    state: NodePolicyState,
    reason: string,
  ): NodePolicy {
    this.requireNodeAdmin(p);
    if (credential.owner !== p.owner)
      throw new Fault('node_not_found', 'Node registration not found.', 404);
    this.enrollment.requireConfirmed(credential.nodeId, p.owner);
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db
        .prepare('SELECT payload FROM node_policies WHERE node_id=?')
        .get(credential.nodeId);
      const prior = row ? nodePolicySchema.parse(JSON.parse(String(row.payload))) : undefined;
      if (prior && prior.owner !== p.owner)
        throw new Fault('node_owner_conflict', 'Node identity is reserved by another owner.', 409);
      if (prior?.state === state) {
        db.exec('COMMIT');
        return prior;
      }
      if (prior?.state === 'revoked')
        throw new Fault(
          'node_revoked',
          'Revocation is terminal. Enroll a new node identity after review.',
          409,
        );
      const next: NodePolicy = {
        nodeId: credential.nodeId,
        owner: p.owner,
        state,
        actor: p.name,
        reason,
        updatedAt: Date.now(),
      };
      const payload = JSON.stringify(next);
      db.prepare(
        'INSERT INTO node_policies VALUES(?,?,?) ON CONFLICT(node_id) DO UPDATE SET payload=excluded.payload',
      ).run(next.nodeId, p.owner, payload);
      db.prepare('INSERT INTO node_policy_events(node_id,owner,payload) VALUES(?,?,?)').run(
        next.nodeId,
        p.owner,
        payload,
      );
      db.exec('COMMIT');
      return next;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  nodePolicyHistory(p: Principal, nodeId: string, after: number, limit: number) {
    this.requireNodeAdmin(p);
    const rows = this.store.db
      .prepare(
        'SELECT id,payload FROM node_policy_events WHERE owner=? AND node_id=? AND id>? ORDER BY id LIMIT ?',
      )
      .all(p.owner, nodeId, after, limit + 1);
    const data = rows
      .slice(0, limit)
      .map((row) => ({ id: Number(row.id), ...(JSON.parse(String(row.payload)) as NodePolicy) }));
    return { data, next_cursor: rows.length > limit ? data.at(-1)!.id : null };
  }
}
