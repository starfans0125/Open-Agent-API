import type { NodeCredential } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { isWriteUnavailable } from '../store/checkpoint.js';
import { runSqliteWrite } from '../store/sqlite-write.js';
import type { Store } from '../store/store.js';
import { KeyReadbacks } from './key-readbacks.js';

type Registry = { credentials: NodeCredential[]; nodes: ReadonlyMap<string, unknown> };
type Ticket = { credential: NodeCredential; payload: string };
const reserved = () =>
  new Fault('node_exists', 'This node ID has already been enrolled or reserved.', 409);
const unconfirmed = () =>
  new Fault(
    'effect_outcome_unknown',
    'Node enrollment could not be confirmed. Check the node registrations before trying again.',
    409,
    true,
  );
const stopping = () => new Fault('shutting_down', 'Gateway is shutting down.', 503);

/** Enrollment publishes only the hash, and only after committed storage has been confirmed. */
export class NodeEnrollment {
  private registry?: Registry;
  private readonly pending: KeyReadbacks<Ticket>;
  private closed = false;

  constructor(private readonly store: Store) {
    this.pending = new KeyReadbacks(store, (ticket) => {
      const seen = this.inspect(ticket);
      if (seen === 'unknown') return false;
      if (seen === 'committed') this.publish(ticket.credential);
      return true;
    });
  }

  attach(registry: Registry): void {
    this.registry = registry;
  }

  requireConfirmed(nodeId: string, owner: string): void {
    const ticket = this.pending.get(nodeId);
    if (ticket) throw ticket.credential.owner === owner ? unconfirmed() : reserved();
  }

  enroll(credential: NodeCredential): void {
    if (this.closed) throw stopping();
    if (!this.registry || this.store.db.isTransaction)
      throw new Fault(
        'persistence_failed',
        'The gateway cannot enroll a node inside another write or without its registry.',
        500,
      );
    const { nodeId, owner } = credential;
    this.requireConfirmed(nodeId, owner);
    const policyExists = this.store.prepare('SELECT 1 FROM node_policies WHERE node_id=?');
    if (
      this.registry.credentials.some((c) => c.nodeId === nodeId) ||
      this.registry.nodes.has(nodeId) ||
      this.store.prepare('SELECT 1 FROM node_credentials WHERE id=?').get(nodeId) ||
      policyExists.get(nodeId)
    )
      throw reserved();

    const payload = JSON.stringify(credential);
    const statement = this.store.prepare(`INSERT INTO node_credentials(id,owner,payload)
      SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM node_policies WHERE node_id=?)`);
    try {
      const result = runSqliteWrite(statement, nodeId, owner, payload, nodeId);
      if (Number(result.changes) !== 1) {
        if (policyExists.get(nodeId)) throw reserved();
        throw new Fault('persistence_failed', 'The node credential was not written.', 500);
      }
    } catch (error) {
      if (!isWriteUnavailable(error)) throw error;
      const ticket = { credential, payload };
      const seen = this.inspect(ticket);
      if (seen === 'absent') throw error;
      if (seen === 'unknown') {
        this.pending.add(nodeId, ticket);
        throw unconfirmed();
      }
    }
    this.publish(credential);
  }

  private inspect({ credential, payload }: Ticket): 'absent' | 'committed' | 'unknown' {
    if (this.store.db.isTransaction) return 'unknown';
    try {
      const saved = this.store
        .prepare('SELECT owner,payload FROM node_credentials WHERE id=?')
        .get(credential.nodeId);
      // Lifecycle revocation writes a policy, not a deletion of the enrollment row.
      if (!saved) return 'absent';
      if (saved.owner === credential.owner && saved.payload === payload) return 'committed';
    } catch {
      // Read failure cannot authorize a worker or release its reserved name.
    }
    return 'unknown';
  }

  private publish(credential: NodeCredential): void {
    if (!this.registry || this.closed) throw stopping();
    if (
      this.registry.credentials.some((c) => c.nodeId === credential.nodeId) ||
      this.registry.nodes.has(credential.nodeId)
    )
      throw reserved();
    this.registry.credentials.push(credential);
  }

  close(): void {
    this.closed = true;
    this.pending.close();
  }
}
