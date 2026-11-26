import { Fault } from '../core/util.js';
import { isWriteUnavailable } from '../store/checkpoint.js';
import { runSqliteWrite } from '../store/sqlite-write.js';
import type { Store } from '../store/store.js';
import type { StoredKey } from './key-types.js';

type ManagedKey = { key: StoredKey; payload: string };
const read = 'SELECT payload FROM api_keys WHERE id=? AND owner=?';
const unconfirmed = () =>
  new Fault(
    'effect_outcome_unknown',
    'The API key revocation could not be confirmed. Check the key state before retrying.',
    409,
    true,
  );

export function readManagedKey(store: Store, owner: string, keyId: string): ManagedKey | undefined {
  const row = store.prepare(read).get(keyId, owner);
  if (!row) return;
  const payload = String(row.payload);
  const key = JSON.parse(payload) as StoredKey;
  if (!key || key.id !== keyId || key.owner !== owner)
    throw new Fault('persistence_failed', 'The stored API key does not match its identity.', 500);
  return { key, payload };
}

/** Confirm the exact revocation before releasing the key's authentication and quota slot. */
export function persistKeyRevocation(store: Store, { key, payload }: ManagedKey): void {
  if (store.db.isTransaction)
    throw new Fault(
      'persistence_failed',
      'The gateway cannot revoke a key inside another write.',
      500,
    );
  if (key.revoked) return;
  const revoked = JSON.stringify({ ...key, revoked: true });
  try {
    const change = runSqliteWrite(
      store.prepare('UPDATE api_keys SET payload=? WHERE id=? AND owner=? AND payload=?'),
      revoked,
      key.id,
      key.owner,
      payload,
    );
    if (Number(change.changes) !== 1)
      throw new Fault('persistence_failed', 'The API key revocation was not written.', 500);
  } catch (error) {
    if (!isWriteUnavailable(error) || store.db.isTransaction) throw error;
    let readback: unknown;
    try {
      readback = store.prepare(read).get(key.id, key.owner)?.payload;
    } catch {
      throw unconfirmed();
    }
    if (readback === revoked) return;
    if (readback === payload) throw error;
    throw unconfirmed();
  }
}
