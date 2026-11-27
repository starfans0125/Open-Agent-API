import { checkAbort } from './util.js';

/** Cancelling an unused body must not wait for a transport acknowledgement or steal a reader. */
export function discardResponseBody(response: Response | undefined): void {
  const body = response?.body;
  if (body && !body.locked) void body.cancel().catch(() => {});
}

/** The owner reads directly, so it can consume the observed bytes before the next async handoff. */
export function acquireResponseReader(response: Response, signal: AbortSignal) {
  if (signal.aborted) discardResponseBody(response);
  checkAbort(signal);
  if (!response.body) return;
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  return {
    reader,
    release() {
      signal.removeEventListener('abort', cancel);
      cancel();
      reader.releaseLock();
    },
  };
}
