import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { Fault } from '../core/util.js';
import { isWriteUnavailable } from './checkpoint.js';
import type { FileWriter, UploadGuard } from './file-writer.js';

type Storage = { db: DatabaseSync; fileWriter: FileWriter; prepare(sql: string): StatementSync };
const failed = () =>
  new Fault('persistence_failed', 'Could not publish the complete artifact batch.', 500, true);
const unconfirmed = () =>
  new Fault(
    'artifact_commit_unconfirmed',
    'The artifact commit could not be confirmed. Its files were retained; do not repeat the producing operation.',
    409,
    true,
  );

/** Deletion rights belong to the staging operation, never to a failed acknowledgement. */
export class ArtifactPublication {
  readonly payload: string;
  readonly id: string;
  readonly owner: string;
  private privateBlob = true;
  constructor(
    readonly store: Storage,
    record: { id: string; owner: string },
    readonly subject: string,
    private unpin: () => void,
  ) {
    this.id = record.id;
    this.owner = record.owner;
    this.payload = JSON.stringify(record);
  }
  insert() {
    if (
      !this.privateBlob ||
      !this.store
        .prepare('INSERT INTO files(id,owner,payload,subject) VALUES(?,?,?,?)')
        .run(this.id, this.owner, this.payload, this.subject).changes
    )
      throw failed();
  }
  keep() {
    if (this.privateBlob) {
      this.privateBlob = false;
      this.unpin();
    }
  }
  async discard(remove: (stillAbsent: () => boolean) => Promise<void>) {
    if (!this.privateBlob) return;
    this.privateBlob = false;
    const absent = () => {
      try {
        return (
          !this.store.db.isTransaction &&
          !this.store.prepare('SELECT 1 FROM files WHERE id=?').get(this.id)
        );
      } catch {
        return false;
      }
    };
    try {
      if (absent()) await remove(absent);
    } finally {
      this.unpin();
    }
  }
}

/** Publish all records together. A readback is one snapshot and checks the complete immutable
 * payload and both ownership columns. It never repeats an INSERT or grants a partial receipt. */
export function publishArtifacts(
  store: Storage,
  items: readonly ArtifactPublication[],
  committed?: () => void,
  guard?: UploadGuard,
  retainedBytes = 0,
): void | Promise<void> {
  if (!items.length) return committed?.();
  const owner = items[0]!.owner;
  if (store.db.isTransaction || items.some((p) => p.store.db !== store.db || p.owner !== owner))
    throw failed();
  const expected = new Map(items.map((p) => [p.id, p]));
  if (expected.size !== items.length) throw failed();
  const ids = JSON.stringify([...expected.keys()]);
  const inspect = () => {
    const rows = store
      .prepare(
        'SELECT id,owner,subject,payload FROM files WHERE id IN (SELECT value FROM json_each(?))',
      )
      .all(ids);
    if (!rows.length) return 'absent';
    return rows.length === items.length &&
      rows.every((r) => {
        const p = expected.get(String(r.id));
        return p && r.owner === p.owner && r.subject === p.subject && r.payload === p.payload;
      })
      ? 'committed'
      : 'unknown';
  };
  return store.fileWriter.publish(owner, retainedBytes, guard, () => {
    let ready = false;
    try {
      for (const p of items) p.insert();
      if (inspect() !== 'committed') throw failed();
      ready = true;
      store.db.exec('COMMIT');
      if (store.db.isTransaction) throw failed();
    } catch (error) {
      let proof: 'committed' | 'absent' | 'unknown' = 'unknown';
      // Only the writer acquired this transaction. Never use its provisional rows
      // as evidence of a commit, even if rollback itself is uncertain.
      if (store.db.isTransaction)
        try {
          store.db.exec('ROLLBACK');
        } catch {
          /* Do not unlink on uncertainty. */
        }
      try {
        if (!store.db.isTransaction) proof = inspect();
      } catch {
        /* An unreadable catalog is not an empty one. */
      }
      if (proof === 'absent') throw error instanceof Fault ? error : failed();
      if (!(ready && isWriteUnavailable(error) && proof === 'committed')) {
        for (const p of items) p.keep();
        throw unconfirmed();
      }
    }
    for (const p of items) p.keep();
    committed?.();
  });
}

export function artifactGuard(signal?: AbortSignal, check?: () => void): UploadGuard | undefined {
  if (!signal) return check;
  const guard = () => {
    if (signal.aborted)
      throw signal.reason instanceof Fault
        ? signal.reason
        : new Fault('cancelled', 'Artifact publication was cancelled before admission.', 409, true);
    check?.();
  };
  return Object.assign(guard, {
    onDisconnect(notify: () => void) {
      signal.addEventListener('abort', notify, { once: true });
      return () => signal.removeEventListener('abort', notify);
    },
  });
}
