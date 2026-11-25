import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withSavepoint } from './savepoint.js';

/** Observe local writes to the tables supplying file references, only during a sweep. */
export function watchFileReferences(db: DatabaseSync, workflows: boolean) {
  if (db.isTransaction) return;
  const prefix = 'oaa_prune_refs_' + randomUUID().replaceAll('-', '');
  const triggers = (workflows ? ['runs', 'workflow_executions'] : ['runs']).flatMap((table) =>
    ['INSERT', 'UPDATE', 'DELETE'].map((operation) => ({
      name: `${prefix}_${table}_${operation}`,
      table,
      operation,
    })),
  );
  const close = () => {
    try {
      if (db.isTransaction) return;
      db.exec(triggers.map(({ name }) => `DROP TRIGGER IF EXISTS temp.${name};`).join(''));
    } catch {
      // The TEMP objects are connection-local; cleanup must not mask a prune result.
    }
  };
  try {
    // Trigger UPDATE targets must be unqualified. Never watch a shadowed revision table.
    if (
      db.prepare("SELECT 1 FROM sqlite_temp_schema WHERE name='retention_reference_revision'").get()
    )
      return undefined;
    const stamp = db.prepare(
      `SELECT revision AS local,(SELECT data_version FROM main.pragma_data_version) AS external
        FROM main.retention_reference_revision WHERE slot=1`,
    );
    stamp.setReadBigInts(true);
    if (typeof stamp.get()?.local !== 'bigint') return undefined;
    withSavepoint(db, () => {
      // The revision must commit with its main database references, not in TEMP.
      db.exec(
        triggers
          .map(
            ({ name, table, operation }) => `CREATE TEMP TRIGGER ${name} AFTER ${operation}
            ON main.${table} BEGIN UPDATE retention_reference_revision
            SET revision=revision+1 WHERE slot=1; END;`,
          )
          .join('\n'),
      );
    });
    const main = db.prepare('PRAGMA main.schema_version');
    const temp = db.prepare('PRAGMA temp.schema_version');
    const mainAt = main.get()?.schema_version;
    const tempAt = temp.get()?.schema_version;
    return {
      read() {
        try {
          if (main.get()?.schema_version !== mainAt || temp.get()?.schema_version !== tempAt)
            return undefined;
          const row = stamp.get();
          if (typeof row?.local === 'bigint' && typeof row.external === 'bigint')
            return `${row.local}:${row.external}`;
        } catch {
          // Without a trustworthy stamp the caller checks the references directly.
        }
        return undefined;
      },
      close,
    };
  } catch {
    close();
    return undefined;
  }
}
