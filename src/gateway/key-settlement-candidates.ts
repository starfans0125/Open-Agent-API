import type { DatabaseSync, StatementSync } from 'node:sqlite';

const terminal = "('completed','failed','cancelled','incomplete','interrupted')";
const ready = 'api_key_terminal_pending';

/** Install with the usage catalog. Keep the journal layout readable by older gateways. */
export function installKeySettlementCandidates(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(ready)) return;

  const fromSummary = `INSERT INTO ${ready}(run_id,owner,key_id)
    SELECT run_id,owner,key_id FROM api_key_pending_runs
    WHERE run_id=NEW.run_id AND owner=NEW.owner AND NEW.status IN ${terminal};`;
  const fromJournal = `INSERT INTO ${ready}(run_id,owner,key_id)
    SELECT NEW.run_id,NEW.owner,NEW.key_id FROM run_summaries
    WHERE run_id=NEW.run_id AND owner=NEW.owner AND status IN ${terminal};`;
  const remove = (row: 'NEW' | 'OLD') => `DELETE FROM ${ready} WHERE run_id=${row}.run_id;`;
  db.exec(`CREATE TABLE ${ready}(
      run_id TEXT PRIMARY KEY, owner TEXT NOT NULL, key_id TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX api_key_terminal_pending_key ON ${ready}(owner,key_id);
    CREATE INDEX api_key_pending_owner_key ON api_key_pending_runs(owner,key_id);
    INSERT INTO ${ready}(run_id,owner,key_id)
    SELECT p.run_id,p.owner,p.key_id FROM api_key_pending_runs p
    JOIN run_summaries s ON s.run_id=p.run_id AND s.owner=p.owner WHERE s.status IN ${terminal};

    CREATE TRIGGER api_key_terminal_summary_insert AFTER INSERT ON run_summaries
      BEGIN ${remove('NEW')} ${fromSummary} END;
    CREATE TRIGGER api_key_terminal_summary_update AFTER UPDATE OF run_id,owner,status ON run_summaries
      WHEN OLD.run_id<>NEW.run_id OR OLD.owner<>NEW.owner
        OR (OLD.status IN ${terminal})<>(NEW.status IN ${terminal})
      BEGIN ${remove('OLD')} ${fromSummary} END;
    CREATE TRIGGER api_key_terminal_summary_delete AFTER DELETE ON run_summaries
      BEGIN ${remove('OLD')} END;

    CREATE TRIGGER api_key_terminal_pending_insert AFTER INSERT ON api_key_pending_runs
      BEGIN ${remove('NEW')} ${fromJournal} END;
    CREATE TRIGGER api_key_terminal_pending_update AFTER UPDATE OF run_id,owner,key_id ON api_key_pending_runs
      BEGIN ${remove('OLD')} ${fromJournal} END;
    CREATE TRIGGER api_key_terminal_pending_delete AFTER DELETE ON api_key_pending_runs
      BEGIN ${remove('OLD')} END;`);
}

// Drive the join from the sparse candidate table, but use the journal and summary as the
// authority for settlement. Preserve journal order, including when credit is limited.
const columns =
  'p.run_id,p.owner,p.key_id,s.status,s.total_tokens,CAST(p.rowid AS TEXT) AS recovery_ordinal';
const candidates = `SELECT ${columns}
  FROM ${ready} r
  CROSS JOIN api_key_pending_runs p ON p.run_id=r.run_id AND p.owner=r.owner AND p.key_id=r.key_id
  CROSS JOIN run_summaries s ON s.run_id=p.run_id AND s.owner=p.owner
  WHERE s.status IN ${terminal}`;
export const pendingKeySettlementPage =
  candidates + ' AND p.rowid>CAST(? AS INTEGER) ORDER BY p.rowid LIMIT ?';
export const pendingKeySettlementPageForKey =
  candidates + ' AND r.owner=? AND r.key_id=? ORDER BY p.rowid LIMIT ?';

const journal = `SELECT ${columns} FROM api_key_pending_runs p
  CROSS JOIN run_summaries s ON s.run_id=p.run_id AND s.owner=p.owner
  WHERE s.status IN ${terminal}`;
type Catalog = { prepare(sql: string): StatementSync };

// Sorting a sparse set is cheap. On a large backlog, keep seeking in journal order
// instead of making every page scan and sort the whole terminal set again.
export function keySettlementCeiling(store: Catalog): string | null {
  const row = store
    .prepare('SELECT CAST(max(rowid) AS TEXT) AS bound FROM api_key_pending_runs')
    .get();
  return row?.bound == null ? null : String(row.bound);
}

export function hasKeySettlements(store: Catalog): boolean {
  return !!store.prepare(`SELECT 1 FROM ${ready} LIMIT 1`).get();
}

export function keySettlements(
  store: Catalog,
  after: string | null,
  size: number,
  through?: string,
) {
  const dense = store.prepare(`SELECT 1 FROM ${ready} LIMIT 1 OFFSET ?`).get(size * 4);
  let sql = dense ? journal : candidates;
  const args: string[] = [];
  if (after !== null) {
    sql += ' AND p.rowid>CAST(? AS INTEGER)';
    args.push(after);
  }
  if (through !== undefined) {
    sql += ' AND p.rowid<=CAST(? AS INTEGER)';
    args.push(through);
  }
  return store.prepare(sql + ' ORDER BY p.rowid LIMIT ?').all(...args, size);
}

export function keySettlementsForKey(store: Catalog, owner: string, keyId: string, size: number) {
  const dense = store
    .prepare(`SELECT 1 FROM ${ready} WHERE owner=? AND key_id=? LIMIT 1 OFFSET ?`)
    .get(owner, keyId, size * 4);
  return store
    .prepare(
      dense
        ? journal + ' AND p.owner=? AND p.key_id=? ORDER BY p.rowid LIMIT ?'
        : pendingKeySettlementPageForKey,
    )
    .all(owner, keyId, size);
}
