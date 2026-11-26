import type { Work } from '../core/contracts.js';
import { sha } from '../core/util.js';
import { CheckpointPersistenceFailure } from '../store/run-checkpoints.js';
import type { ModelPermit } from '../store/model-turns.js';
import { modelContextWitness } from './model-context.js';

type ModelWork = Extract<Work, { kind: 'model' }>;
function optionsFingerprint(work: ModelWork) {
  const { credential: _key, messages: _messages, context, ...options } = work;
  const files = context.files.map(({ content: _bytes, ...metadata }) => metadata);
  return sha(JSON.stringify({ ...options, context: { ...context, files } }));
}

/** This gate is private to a single in-flight job. Compare immutable byte strings by
 * value, without rehashing the workspace or including the provider key in any receipt. */
export function bindModelRequest(
  request: ModelWork,
  {
    admittedContext,
    rejectChangedRequest,
  }: Pick<ModelPermit, 'admittedContext' | 'rejectChangedRequest'>,
) {
  const { bytes: messageBytes, digest } = admittedContext;
  const signature = optionsFingerprint(request),
    bytes = request.context.files.map((f) => f.content),
    key = request.credential?.apiKey;
  return (actual: Work): undefined => {
    let valid = false;
    try {
      if (
        actual.kind === 'model' &&
        actual.credential?.apiKey === key &&
        actual.context.files.length === bytes.length &&
        actual.context.files.every((f, i) => f.content === bytes[i]) &&
        optionsFingerprint(actual) === signature
      ) {
        const witness = modelContextWitness(actual.messages, messageBytes);
        valid = witness.bytes === messageBytes && witness.digest === digest;
      }
    } catch {
      /* A changed or non-serializable request cannot be sent. */
    }
    if (!valid) {
      rejectChangedRequest();
      throw new CheckpointPersistenceFailure(
        'The model request changed before handoff. No work was sent.',
      );
    }
  };
}
