import { Fault } from '../core/util.js';
import { isWriteUnavailable } from '../store/checkpoint.js';
import { runSqliteWrite } from '../store/sqlite-write.js';
import type { Store } from '../store/store.js';
import { withoutSqliteBusyWait } from '../store/write-lock.js';
import type { StoredKey } from './key-types.js';

type ManagedKey = { key: StoredKey; payload: string };
type PendingRevocation = ManagedKey & { revokedPayload: string };
const FIRST_WAIT = 100;
const MAX_WAIT = 5000;
const READS_PER_SLICE = 16;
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
  private readonly pending = new Map<string, PendingRevocation>();
  private timer?: NodeJS.Timeout;
  private remaining = 0;
  private backoff = FIRST_WAIT;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly publish: (key: StoredKey) => void,
  ) {}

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
        this.pending.set(key.id, ticket);
        this.schedule(FIRST_WAIT);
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

  private schedule(delay: number): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => this.tick(), delay).unref();
  }

  private tick(): void {
    this.timer = undefined;
    if (this.closed || !this.pending.size) return;
    if (!this.store.db.isTransaction) {
      try {
        withoutSqliteBusyWait(this.store.db, () => this.slice());
      } catch {
        // The next pass can retry readback after the connection becomes usable again.
        this.remaining = 0;
      }
    } else this.remaining = 0;
    if (!this.pending.size) {
      this.remaining = 0;
      this.backoff = FIRST_WAIT;
    } else if (this.remaining) this.schedule(1);
    else {
      this.backoff = Math.min(MAX_WAIT, this.backoff * 2);
      this.schedule(this.backoff);
    }
  }

  private slice(): void {
    if (!this.remaining) this.remaining = this.pending.size;
    const until = performance.now() + 4;
    for (let i = 0; i < READS_PER_SLICE && this.remaining && this.pending.size; i++) {
      const [id, ticket] = this.pending.entries().next().value!;
      const outcome = this.inspect(ticket);
      if (outcome === 'revoked') this.publish(ticket.key);
      this.pending.delete(id);
      if (outcome === 'unknown') this.pending.set(id, ticket);
      else this.backoff = FIRST_WAIT;
      this.remaining--;
      if (performance.now() >= until) break;
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }
}
