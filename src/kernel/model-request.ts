import { createHash } from 'node:crypto';
import type { Work } from '../core/contracts.js';
import { CheckpointPersistenceFailure } from '../store/run-checkpoints.js';

type ModelWork = Extract<Work, { kind: 'model' }>;
function fingerprint(work: ModelWork, encoded?: string) {
  const { credential: _key, messages, context, ...options } = work;
  const files = context.files.map(({ content: _bytes, ...metadata }) => metadata);
  return createHash('sha256')
    .update(JSON.stringify({ ...options, context: { ...context, files } }))
    .update('\0')
    .update(encoded ?? JSON.stringify(messages))
    .digest('hex');
}

/** This gate is private to a single in-flight job. Compare immutable byte strings by
 * value, without rehashing the workspace or including the provider key in any receipt. */
export function bindModelRequest(request: ModelWork, encodedMessages: string) {
  const signature = fingerprint(request, encodedMessages),
    bytes = request.context.files.map((f) => f.content),
    key = request.credential?.apiKey;
  return (actual: Work): undefined => {
    let valid = false;
    try {
      valid =
        actual.kind === 'model' &&
        actual.credential?.apiKey === key &&
        actual.context.files.length === bytes.length &&
        actual.context.files.every((f, i) => f.content === bytes[i]) &&
        fingerprint(actual) === signature;
    } catch {
      /* A changed or non-serializable request cannot be sent. */
    }
    if (!valid)
      throw new CheckpointPersistenceFailure(
        'The model request changed before handoff. No work was sent.',
      );
  };
}
