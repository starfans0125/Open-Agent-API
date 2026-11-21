import type { Store } from '../store/store.js';
import { Fault } from '../core/util.js';
import { UploadWaitBudget, type UploadPolicy } from '../store/upload-budget.js';

type Subscriber = { check: () => void; accept: (id: string) => void; fail: (e: unknown) => void };
type Flight = { callers: Set<Subscriber>; listeners: Set<() => void> };
const staging = new WeakMap<Store, Map<string, Flight>>();
const joiners = new WeakMap<Store, UploadWaitBudget>();
const key = (owner: string, subject: string, digest: string) =>
  JSON.stringify([owner, subject, digest]);
export function stagingCopy(store: Store, owner: string, subject: string, digest: string) {
  return staging.get(store)?.has(key(owner, subject, digest)) ?? false;
}
function materialize(
  store: Store,
  flight: Flight,
  owner: string,
  subject: string,
  name: string,
  bytes: Buffer,
  policy: UploadPolicy,
) {
  const guard = Object.assign(
    () => {
      let failure: unknown;
      for (const c of flight.callers) {
        try {
          c.check();
          return;
        } catch (e) {
          failure = e;
        }
      }
      throw failure ?? new Fault('request_cancelled', 'No caller is waiting for this image.', 499);
    },
    {
      onDisconnect(notify: () => void) {
        flight.listeners.add(notify);
        return () => {
          flight.listeners.delete(notify);
        };
      },
    },
  );
  void store
    .addFile(owner, name, bytes, undefined, undefined, subject, { ...policy, guard })
    .then(async (file) => {
      // Even if every caller left after commit, retire this unclaimed input through its journal.
      const handoff = store.provisionalInputs.hold(owner, [file.id]);
      try {
        for (const c of flight.callers) c.accept(file.id);
      } finally {
        await store.provisionalInputs.release(handoff);
      }
    })
    .catch((error) => {
      for (const c of flight.callers) c.fail(error);
    });
}

/** Share only the private materialization, not a run, its grants or its acceptance. */
export async function stageImage(
  store: Store,
  owner: string,
  subject: string,
  digest: string,
  name: string,
  bytes: Buffer,
  policy: UploadPolicy,
  held: string[],
) {
  let pool = staging.get(store);
  if (!pool) staging.set(store, (pool = new Map()));
  const id = key(owner, subject, digest),
    existing = pool.get(id);
  const check = () => policy.guard?.();
  check();
  const flight: Flight = existing ?? { callers: new Set(), listeners: new Set() };
  let leave: (() => void) | undefined, unsubscribe: (() => void) | undefined;
  if (existing) {
    let budget = joiners.get(store);
    if (!budget) joiners.set(store, (budget = new UploadWaitBudget()));
    leave = budget.take(owner, bytes.length);
  } else pool.set(id, flight);
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const detach = () => {
    if (!flight.callers.delete(caller)) return;
    leave?.();
    unsubscribe?.();
    if (!flight.callers.size) {
      if (pool.get(id) === flight) pool.delete(id);
      for (const notify of flight.listeners) notify();
    }
  };
  const caller: Subscriber = {
    check,
    accept(file) {
      try {
        check();
        held.push(...store.provisionalInputs.hold(owner, [file]));
        resolve(file);
      } catch (error) {
        reject(error);
      } finally {
        detach();
      }
    },
    fail(error) {
      detach();
      reject(error);
    },
  };
  flight.callers.add(caller);
  try {
    unsubscribe = policy.guard?.onDisconnect?.(() => {
      try {
        check();
      } catch (error) {
        caller.fail(error);
      }
    });
    if (!flight.callers.has(caller)) unsubscribe?.();
  } catch (error) {
    caller.fail(error);
  }
  if (!existing && flight.callers.size)
    materialize(store, flight, owner, subject, name, bytes, policy);
  return promise;
}
