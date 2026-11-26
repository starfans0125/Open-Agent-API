import type { KeyQuota, Principal } from '../core/contracts.js';
import { isOwnerWide } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { runSqliteWrite } from '../store/sqlite-write.js';
import type { Store } from '../store/store.js';
import { assertMayManageKey, assertQuotaWithin } from './key-guard.js';
import type { StageQuota } from './key-quota-resets.js';
import type { StoredKey } from './key-types.js';

export function prepareKeyQuota(
  store: Store,
  configured: readonly { principal: Principal }[],
  managed: Map<string, StoredKey>,
  actor: Principal,
  keyId: string,
  quota: KeyQuota | undefined,
  requireActive: boolean,
): StageQuota {
  const unavailable = () =>
    new Fault('key_not_found', 'API key was not found for this owner.', 404);
  const apply = (target: { quota?: KeyQuota }) => {
    if (quota && Object.keys(quota).length) target.quota = quota;
    else delete target.quota;
  };
  const authorize = (agents: string[]) => {
    assertMayManageKey(actor, keyId, [{ id: keyId, agents }]);
    assertQuotaWithin(actor, quota);
  };
  const row = store
    .prepare('SELECT payload FROM api_keys WHERE id=? AND owner=?')
    .get(keyId, actor.owner);
  if (row) {
    const key = JSON.parse(String(row.payload)) as StoredKey;
    if ((requireActive && key.revoked) || key.owner !== actor.owner || key.id !== keyId)
      throw unavailable();
    if (key.accountId && !isOwnerWide(actor))
      throw new Fault(
        'scope_denied',
        'Managing developer account keys requires an owner-wide admin key.',
        403,
      );
    authorize(key.agents);
    apply(key);
    return () => {
      const result = runSqliteWrite(
        store.prepare('UPDATE api_keys SET payload=? WHERE id=? AND owner=?'),
        JSON.stringify(key),
        keyId,
        actor.owner,
      );
      if (Number(result.changes) !== 1) throw unavailable();
      return () => {
        // A delayed readback must not put a revoked key back into the authentication cache.
        if (!key.revoked && managed.get(key.hash)?.id === key.id) managed.set(key.hash, key);
      };
    };
  }
  const cfg = configured.find(
    ({ principal }) =>
      principal.owner === actor.owner &&
      (principal.keyId === keyId || `config:${principal.name}` === keyId),
  );
  if (!cfg) throw unavailable();
  authorize(cfg.principal.agents);
  return () => () => apply(cfg.principal);
}
