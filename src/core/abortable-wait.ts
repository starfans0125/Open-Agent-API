import { abortError } from './util.js';

type Outcome<T> = { value: T } | { error: unknown };

/** Stop observing a promise without stopping its producer or retaining abandoned consumers. */
export class AbortableWait<T> {
  private outcome?: Outcome<T>;
  private readonly waiting = new Set<(outcome: Outcome<T>) => void>();

  constructor(promise: Promise<T>) {
    const settle = (outcome: Outcome<T>) => {
      this.outcome = outcome;
      for (const finish of this.waiting) finish(outcome);
    };
    void promise.then(
      (value) => settle({ value }),
      (error: unknown) => settle({ error }),
    );
  }

  wait(signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError());
    const outcome = this.outcome;
    if (outcome)
      return 'value' in outcome ? Promise.resolve(outcome.value) : Promise.reject(outcome.error);
    const waiter = Promise.withResolvers<T>();
    const finish = (outcome: Outcome<T>) => {
      this.waiting.delete(finish);
      signal.removeEventListener('abort', abort);
      if ('value' in outcome) waiter.resolve(outcome.value);
      else waiter.reject(outcome.error);
    };
    const abort = () => finish({ error: abortError() });
    this.waiting.add(finish);
    signal.addEventListener('abort', abort, { once: true });
    return waiter.promise;
  }
}
