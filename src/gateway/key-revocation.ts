import { Fault } from '../core/util.js';
import { isWriteUnavailable } from '../store/checkpoint.js';
import { runSqliteWrite } from '../store/sqlite-write.js';
import type { Store } from '../store/store.js';
import type { StoredKey } from './key-types.js';
import { KeyReadbacks } from './key-readbacks.js';

type ManagedKey = { key: StoredKey; payload: string };
type PendingRevocation = ManagedKey & { revokedPayload: string };
const read = 'SELECT payload FROM api_keys WHERE id=? AND owner=?';
const unconfirmed = () =>
  new Fault(
    'effect_outcome_unknown',
    'The API key revocation could not be confirmed. Check the key state before retrying.',
    409,
    true,
  );

function readManagedKey(store: Store, owner: string, keyId: string): ManagedKey | undefined {
  const row = store.prepare(read).get(keyId, owner);
  if (!row) return;
  const payload = String(row.payload);
  const key = JSON.parse(payload) as StoredKey;
  if (!key || key.id !== keyId || key.owner !== owner)
    throw new Fault('persistence_failed', 'The stored API key does not match its identity.', 500);
  return { key, payload };
}

/** Fence only the affected credential. Recovery reads evidence and never reissues the write. */
export class KeyRevocations {
  private readonly pending: KeyReadbacks<PendingRevocation>;

  constructor(
    private readonly store: Store,
    private readonly publish: (key: StoredKey) => void,
  ) {
    this.pending = new KeyReadbacks(store, (ticket) => {
      const outcome = this.inspect(ticket);
      if (outcome === 'revoked') this.publish(ticket.key);
      return outcome !== 'unknown';
    });
  }

  readKey(owner: string, keyId: string): ManagedKey | undefined {
    const ticket = this.pending.get(keyId);
    // Repeated requests still authorize the same target before seeing the fence.
    return ticket?.key.owner === owner ? ticket : readManagedKey(this.store, owner, keyId);
  }

  requireConfirmed(keyId?: string): void {
    if (keyId !== undefined && this.pending.has(keyId)) throw unconfirmed();
  }

  revoke(record: ManagedKey): void {
    const { key, payload } = record;
    this.requireConfirmed(key.id);
    if (this.store.db.isTransaction)
      throw new Fault(
        'persistence_failed',
        'The gateway cannot revoke a key inside another write.',
        500,
      );
    if (key.revoked) return this.publish(key);

    const revokedPayload = JSON.stringify({ ...key, revoked: true });
    const statement = this.store.prepare(
      'UPDATE api_keys SET payload=? WHERE id=? AND owner=? AND payload=?',
    );
    try {
      const change = runSqliteWrite(statement, revokedPayload, key.id, key.owner, payload);
      if (Number(change.changes) !== 1)
        throw new Fault('persistence_failed', 'The API key revocation was not written.', 500);
    } catch (error) {
      if (!isWriteUnavailable(error)) throw error;
      const ticket = { ...record, revokedPayload };
      const outcome = this.inspect(ticket);
      if (outcome === 'active') throw error;
      if (outcome === 'unknown') {
        this.pending.add(key.id, ticket);
        this.store.authorizationChanged(key.owner);
        throw unconfirmed();
      }
    }
    this.publish(key);
  }

  private inspect({
    key,
    payload,
    revokedPayload,
  }: PendingRevocation): 'active' | 'revoked' | 'unknown' {
    if (this.store.db.isTransaction) return 'unknown';
    try {
      const actual = this.store.prepare(read).get(key.id, key.owner)?.payload;
      if (actual === revokedPayload) return 'revoked';
      if (actual === payload) return 'active';
    } catch {
      // Unreadable proof is neither a commit nor a rollback.
    }
    return 'unknown';
  }

  close(): void {
    this.pending.close();
  }
}
