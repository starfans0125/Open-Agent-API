import type { WorkEvent } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import type { Emit } from './shared.js';

/** ACP notifications have no wire acknowledgement. Keep the local sink's acknowledgement
 * separate from end_turn, without retaining a list of chunks or serializing their delivery. */
export function acpDeliveries(emit: Emit, onFailure: (error: Error) => void) {
  let pending = 0,
    failure: Error | undefined,
    drained: PromiseWithResolvers<void> | undefined;
  const complete = () => {
    if (--pending === 0) drained?.resolve();
  };
  const failed = (reason: unknown) => {
    if (!failure) {
      failure = reason instanceof Error ? reason : new Fault('event_failed', String(reason), 500);
      drained?.resolve();
      onFailure(failure);
    }
    complete();
  };
  return {
    report(event: WorkEvent) {
      if (failure) return;
      pending++;
      try {
        void emit(event).then(complete, failed);
      } catch (reason) {
        failed(reason);
      }
    },
    drain(): void | Promise<void> {
      if (failure) throw failure;
      if (!pending) return;
      drained ??= Promise.withResolvers<void>();
      return drained.promise.then(() => {
        if (failure) throw failure;
      });
    },
  };
}
