import { nodePolicySchema, type NodePolicy, type NodePolicyState } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { runSqliteWrite } from '../store/sqlite-write.js';
import type { Store } from '../store/store.js';
import { tryBeginWrite } from '../store/write-lock.js';
import { KeyReadbacks } from './key-readbacks.js';

type Applied = { affected_jobs: number; disconnected: boolean };
type Runtime = {
  applyPolicy(policy: NodePolicy): Applied;
  fencePolicy(nodeId: string, owner: string, blocked: boolean): void;
  isLocal(nodeId: string): boolean;
};
type Ticket = { next: NodePolicy; prior: string | null; payload: string; auditId: string };
type Witness = {
  policy_owner: string | null;
  policy_payload: string | null;
  event_node: string | null;
  event_owner: string | null;
  event_payload: string | null;
  high_water: string | null;
};
const integrity = () =>
  new Fault('node_policy_integrity', 'The node policy and audit record do not agree.', 500);
const unconfirmed = () =>
  new Fault(
    'effect_outcome_unknown',
    'The node policy could not be confirmed. Check the node registration or policy history before trying again.',
    409,
    true,
  );

/** Write policy and audit together. An uncertain receipt fences authority until readback. */
export class NodePolicyWrites {
  private runtime?: Runtime;
  private readonly pending: KeyReadbacks<Ticket>;
  private closed = false;

  constructor(private readonly store: Store) {
    this.pending = new KeyReadbacks(store, (ticket) => {
      const seen = this.inspect(ticket);
      if (seen === 'unknown') return false;
      if (seen === 'committed') this.runtime!.applyPolicy(ticket.next);
      else this.runtime!.fencePolicy(ticket.next.nodeId, ticket.next.owner, false);
      return true;
    });
  }

  attach(runtime: Runtime): void {
    this.runtime = runtime;
  }

  set(
    nodeId: string,
    owner: string,
    state: NodePolicyState,
    actor: string,
    reason: string,
  ): Applied {
    if (this.closed) throw new Fault('shutting_down', 'Gateway is shutting down.', 503);
    if (!this.runtime || this.store.db.isTransaction)
      throw new Fault(
        'persistence_failed',
        'The gateway cannot write a node policy inside another write or without its registry.',
        500,
      );
    if (this.runtime.isLocal(nodeId))
      throw new Fault(
        'local_node_policy',
        'Remote credential controls cannot change the local worker.',
        409,
      );
    if (this.pending.has(nodeId)) throw unconfirmed();
    const policy = this.write(nodeId, owner, state, actor, reason);
    return this.runtime.applyPolicy(policy);
  }

  private write(
    nodeId: string,
    owner: string,
    state: NodePolicyState,
    actor: string,
    reason: string,
  ): NodePolicy {
    const db = this.store.db;
    let ticket: Ticket | undefined;
    let commitStarted = false;
    try {
      tryBeginWrite(db, Number(db.prepare('PRAGMA busy_timeout').get()!.timeout));
      const row = this.store
        .prepare('SELECT owner,payload FROM node_policies WHERE node_id=?')
        .get(nodeId);
      if (row && row.owner !== owner)
        throw new Fault('node_owner_conflict', 'Node identity is reserved by another owner.', 409);
      const prior = row ? nodePolicySchema.parse(JSON.parse(String(row.payload))) : undefined;
      if (prior && (prior.nodeId !== nodeId || prior.owner !== owner)) throw integrity();
      if (prior?.state === state) {
        db.exec('ROLLBACK'); // This transaction has not written a policy or an audit entry.
        return prior;
      }
      if (prior?.state === 'revoked')
        throw new Fault(
          'node_revoked',
          'Revocation is terminal. Enroll a new node identity after review.',
          409,
        );

      const next: NodePolicy = { nodeId, owner, state, actor, reason, updatedAt: Date.now() };
      const payload = JSON.stringify(next);
      const policy = runSqliteWrite(
        this.store.prepare(`INSERT INTO node_policies VALUES(?,?,?)
        ON CONFLICT(node_id) DO UPDATE SET payload=excluded.payload`),
        nodeId,
        owner,
        payload,
      );
      const audit = runSqliteWrite(
        this.store.prepare('INSERT INTO node_policy_events(node_id,owner,payload) VALUES(?,?,?)'),
        nodeId,
        owner,
        payload,
      );
      if (Number(policy.changes) !== 1 || Number(audit.changes) !== 1) throw integrity();
      ticket = {
        next,
        prior: row ? String(row.payload) : null,
        payload,
        auditId: String(audit.lastInsertRowid),
      };
      if (!this.matches(ticket, this.witness(ticket))) throw integrity();
      commitStarted = true;
      db.exec('COMMIT');
      if (db.isTransaction) throw integrity();
      return next;
    } catch (error) {
      let rolledBack = false;
      if (db.isTransaction) {
        try {
          db.exec('ROLLBACK');
          rolledBack = !db.isTransaction;
        } catch {
          // A failed rollback acknowledgement is not proof of rollback either.
        }
      }
      if (rolledBack || !ticket || (!commitStarted && !db.isTransaction)) throw error;
      const seen = this.inspect(ticket);
      if (seen === 'committed') return ticket.next;
      if (seen === 'absent') throw error;
      this.pending.add(nodeId, ticket);
      this.runtime!.fencePolicy(nodeId, owner, true);
      throw unconfirmed();
    }
  }

  private witness({ next, auditId }: Ticket): Witness {
    return this.store
      .prepare(
        `SELECT p.owner AS policy_owner,p.payload AS policy_payload,
      e.node_id AS event_node,e.owner AS event_owner,e.payload AS event_payload,
      (SELECT CAST(seq AS TEXT) FROM sqlite_sequence WHERE name='node_policy_events') AS high_water
      FROM (SELECT 1) LEFT JOIN node_policies p ON p.node_id=$node
      LEFT JOIN node_policy_events e ON e.id=CAST($event AS INTEGER)`,
      )
      .get({ node: next.nodeId, event: auditId }) as Witness;
  }

  private matches(ticket: Ticket, row: Witness): boolean {
    const { nodeId, owner } = ticket.next;
    return (
      row.policy_owner === owner &&
      row.policy_payload === ticket.payload &&
      row.event_node === nodeId &&
      row.event_owner === owner &&
      row.event_payload === ticket.payload
    );
  }

  private inspect(ticket: Ticket): 'committed' | 'absent' | 'unknown' {
    if (this.store.db.isTransaction) return 'unknown';
    try {
      const row = this.witness(ticket);
      if (this.matches(ticket, row)) return 'committed';
      if (
        row.policy_payload !== ticket.prior ||
        row.policy_owner !== (ticket.prior === null ? null : ticket.next.owner)
      )
        return 'unknown';
      // A rolled-back audit ID can be reused by a different node. A committed ID cannot.
      if (row.event_node !== null && row.event_node !== ticket.next.nodeId) return 'absent';
      if (
        row.event_node === null &&
        (row.high_water === null || BigInt(row.high_water) < BigInt(ticket.auditId))
      )
        return 'absent';
    } catch {
      // Unavailable evidence leaves the fence intact.
    }
    return 'unknown';
  }

  close(): void {
    this.closed = true;
    this.pending.close();
  }
}
