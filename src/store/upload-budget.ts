import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { Fault } from '../core/util.js';
import { bi } from '../core/locale.js';
import type { UploadGuard } from './upload-writer.js';
export { UploadWaitBudget, UploadWriter } from './upload-writer.js';
import { fileBytes, fileDigest as digest } from './upload-facts.js';
import { fileScopeIndexSpec, fileScopeLayout, scopeOnlyIndexSpec } from './file-scope-index.js';
import { uploadUsage, type UsageConnection } from './upload-usage.js';

export type UploadPolicy = {
  kind: 'inline' | 'upload';
  limit?: number;
  guard?: UploadGuard;
  coldReads?: {
    retry(
      owner: string,
      subject: string,
      retainedBytes: number,
      guard: UploadGuard | undefined,
      reserve: () => Promise<void>,
    ): Promise<void>;
  };
};
export class UnconfirmedFileCommit extends Fault {
  constructor(readonly fileId: string) {
    super(
      'file_commit_unconfirmed',
      bi(
        `无法确认文件 ${fileId} 的提交结果，请按 ID 核对后再决定是否重传。`,
        `The commit for file ${fileId} could not be confirmed. Check the file before uploading again.`,
      ),
      409,
      true,
    );
  }
}
type Statements = { prepare(sql: string): StatementSync };
const size = fileBytes('payload');
export function installUploadBudget(db: DatabaseSync, cappedUploads = false) {
  // Never rebuild an existing index on startup or charge uncapped stores an extra
  // expression evaluation on every write. A new empty capped catalog needs no backfill.
  if (fileScopeLayout(db) === 'missing') {
    const charge = cappedUploads && !db.prepare('SELECT 1 FROM main.files LIMIT 1').get();
    db.exec(`CREATE INDEX IF NOT EXISTS ${charge ? fileScopeIndexSpec : scopeOnlyIndexSpec}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS file_upload_facts ON files(owner,subject,${digest},${size});
    CREATE INDEX IF NOT EXISTS oaa_upload_reservations ON oaa_inline_inputs(owner,subject,bytes) WHERE phase='writing';`);
}
export function storedUploadCopy(
  store: Statements,
  owner: string,
  subject: string,
  hash: string,
  bytes: number,
) {
  const r = store
    .prepare(
      `SELECT id FROM files INDEXED BY file_upload_facts WHERE owner=? AND subject=? AND ${digest}=? AND ${size}=? ORDER BY rowid LIMIT 1`,
    )
    .get(owner, subject, hash, bytes);
  return r ? String(r.id) : undefined;
}
export function checkUploadRoom(
  store: UsageConnection,
  owner: string,
  subject: string,
  incoming: number,
  limit?: number,
  deferLarge = false,
) {
  if (limit === undefined) return;
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(incoming) || incoming < 0)
    throw new Fault('persistence_failed', 'Cannot verify the requested storage amount.', 500);
  const { used, reserved } = uploadUsage(store, owner, subject, deferLarge);
  if (
    typeof used !== 'number' ||
    typeof reserved !== 'number' ||
    used < 0 ||
    reserved < 0 ||
    !Number.isSafeInteger(used + reserved)
  )
    throw new Fault('persistence_failed', 'Cannot verify stored file usage for this caller.', 500);
  if (incoming > limit - used - reserved)
    throw new Fault(
      'storage_quota_exceeded',
      `This caller may store at most ${limit} bytes of files.`,
      413,
    );
}
