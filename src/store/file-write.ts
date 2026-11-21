import {
  getArtifactByteLimit,
  storeArtifactStreamOrPath,
  trackStagingBlob,
  type ArtifactWriteStore,
  type StoredArtifactRecord,
} from './large-artifacts.js';
import type { ProvisionalInputs } from './provisional-inputs.js';
import type { UploadPolicy } from './upload-budget.js';
import { Fault, id, relativeName, sha } from '../core/util.js';
import { LEGACY_SUBJECT } from '../core/contracts.js';
import { LIMITS } from '../core/limits.js';

export async function writeFileRecord(
  store: ArtifactWriteStore & { provisionalInputs: ProvisionalInputs },
  source: Pick<StoredArtifactRecord, 'owner' | 'name' | 'allowedNodes' | 'runId'> & {
    bytes: Buffer;
    subject?: string;
    signal?: AbortSignal;
  },
  origin?: 'inline' | UploadPolicy,
): Promise<StoredArtifactRecord> {
  const { owner, name, bytes, allowedNodes, runId, subject = LEGACY_SUBJECT } = source;
  relativeName(name);
  if (bytes.length > (runId ? getArtifactByteLimit(store) : LIMITS.fileBytes))
    throw new Fault('file_too_large', 'File exceeds size limit.', 413);
  if (!origin) return storeArtifactStreamOrPath(store, source);
  const file = {
    id: id(runId ? 'artifact' : 'file'),
    owner,
    name,
    sha256: sha(bytes),
    bytes: bytes.length,
    createdAt: Date.now(),
    allowedNodes,
    runId,
  };
  const unpin = trackStagingBlob(store.db, file.id);
  const insert = () =>
    store
      .prepare('INSERT INTO files(id,owner,payload,subject) VALUES(?,?,?,?)')
      .run(file.id, file.owner, JSON.stringify(file), subject);
  try {
    await store.provisionalInputs.write(
      file,
      subject,
      bytes,
      insert,
      origin === 'inline' ? { kind: 'inline' } : origin,
    );
    return file;
  } finally {
    unpin();
  }
}
