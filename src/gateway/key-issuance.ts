import { Fault } from '../core/util.js';
import { isWriteUnavailable } from '../store/checkpoint.js';
import { runSqliteWrite } from '../store/sqlite-write.js';
import type { Store } from '../store/store.js';
import { KeyReadbacks } from './key-readbacks.js';
import type { StoredKey } from './key-types.js';

type Ticket = { key: StoredKey; payload: string; capacity?: string };
const unconfirmed = () =>
  new Fault(
    'effect_outcome_unknown',
    'The API key issuance could not be confirmed. Check the key list before issuing another key.',
    409,
    true,
  );

/** Pending issuance owns a slot, not a token. Readback can publish metadata but never a secret. */
export class KeyIssuance {
  private readonly heldSlots = new Map<string, number>();
  private readonly pending: KeyReadbacks<Ticket>;

  constructor(
    private readonly store: Store,
    private readonly publish: (key: StoredKey, order: bigint) => void,
  ) {
    this.pending = new KeyReadbacks(store, (ticket) => {
      const seen = this.inspect(ticket);
      if (seen === 'unknown') return false;
      if (seen !== 'absent') this.publish(ticket.key, seen);
      this.release(ticket.capacity);
      return true;
    });
  }

  reservedSlots(scope: string): number {
    return this.heldSlots.get(scope) ?? 0;
  }
  isPending(id: string): boolean {
    return this.pending.has(id);
  }
  requireConfirmed(id: string): void {
    if (this.isPending(id)) throw unconfirmed();
  }

  issue(key: StoredKey, capacity?: string): void {
    this.requireConfirmed(key.id);
    if (this.store.db.isTransaction)
      throw new Fault(
        'persistence_failed',
        'The gateway cannot issue a key inside another write.',
        500,
      );
    const payload = JSON.stringify(key);
    const statement = this.store.prepare('INSERT INTO api_keys VALUES(?,?,?)');
    if (capacity !== undefined) this.heldSlots.set(capacity, this.reservedSlots(capacity) + 1);
    try {
      let order: bigint;
      try {
        const result = runSqliteWrite(statement, key.id, key.owner, payload);
        if (Number(result.changes) !== 1)
          throw new Fault('persistence_failed', 'The API key was not written.', 500);
        order = BigInt(result.lastInsertRowid);
      } catch (error) {
        if (!isWriteUnavailable(error)) throw error;
        const ticket = { key, payload, capacity };
        const seen = this.inspect(ticket);
        if (seen === 'unknown') {
          this.pending.add(key.id, ticket);
          throw unconfirmed();
        }
        if (seen === 'absent') throw error;
        order = seen;
      }
      this.publish(key, order);
    } finally {
      if (!this.isPending(key.id)) this.release(capacity);
    }
  }

  private inspect({ key, payload }: Ticket): bigint | 'absent' | 'unknown' {
    if (this.store.db.isTransaction) return 'unknown';
    try {
      const row = this.store
        .prepare('SELECT owner,payload,CAST(rowid AS TEXT) AS key_order FROM api_keys WHERE id=?')
        .get(key.id);
      // API key deletion is a revocation flag, not a physical removal of the row.
      if (!row) return 'absent';
      if (row.owner === key.owner && row.payload === payload && typeof row.key_order === 'string')
        return BigInt(row.key_order);
    } catch {
      // An unreadable record cannot release a slot or make the key live.
    }
    return 'unknown';
  }

  private release(scope?: string): void {
    if (scope === undefined) return;
    const remaining = this.reservedSlots(scope) - 1;
    if (remaining > 0) this.heldSlots.set(scope, remaining);
    else this.heldSlots.delete(scope);
  }

  close(): void {
    this.pending.close();
    this.heldSlots.clear();
  }
}
