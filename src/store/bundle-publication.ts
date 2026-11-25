import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { AgentBundle } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { replaceSkillExports } from './skill-exports.js';

export function commitBundlePublication(
  store: { db: DatabaseSync; prepare(sql: string): StatementSync },
  owner: string,
  bundle: AgentBundle,
  serialized: string,
  persistMetadata?: () => void,
): void {
  const { db } = store;
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = store.prepare('SELECT owner FROM bundles WHERE digest=?').get(bundle.digest);
    if (existing && existing.owner !== owner)
      throw new Fault('bundle_owner_conflict', 'The bundle digest belongs to another owner.', 409);
    store
      .prepare('INSERT OR IGNORE INTO bundles VALUES(?,?,?,?,?)')
      .run(bundle.digest, owner, bundle.agent.id, serialized, Date.now());
    const changed = store
      .prepare(
        `
      INSERT INTO agents VALUES(?,?,?)
      ON CONFLICT(owner,id) DO UPDATE SET digest=excluded.digest WHERE digest<>excluded.digest`,
      )
      .run(owner, bundle.agent.id, bundle.digest);
    if (changed.changes) replaceSkillExports(store, owner, bundle);
    persistMetadata?.();
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
