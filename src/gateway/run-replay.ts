import { setImmediate as nextTurn } from 'node:timers/promises';
import type { RunEvent } from '../core/contracts.js';
import type { Store } from '../store/store.js';
import type { ReplayPagePlan } from '../store/event-history.js';
import { isOversizedEvent, REPLAY_PAGE_BYTES } from '../store/event-replay-size.js';
import { replayBudget } from './replay-budget.js';
import type { openEventStream } from './streams.js';

const REPLAY_BATCH = 500;
const REPLAY_HIGH_WATER = 1024 * 1024;

type ReplayStream = Pick<
  ReturnType<typeof openEventStream>,
  'closed' | 'backlog' | 'drained' | 'onClose' | 'onTransportClose'
> &
  Partial<Pick<ReturnType<typeof openEventStream>, 'replayPressure'>>;

/** Reads committed events by cursor; a stalled client never accumulates an in-memory event list. */
export function attachRunReplay(
  store: Pick<Store, 'events' | 'planReplayHistory' | 'replayHistory'>,
  runId: string,
  stream: ReplayStream,
  observer: {
    native?: boolean;
    subject: string;
    owner?: string;
    revalidate: () => void;
    cursor: () => number;
    event: (event: RunEvent) => void;
    ready: () => void;
    error: (error: unknown) => void;
  },
) {
  let catchingUp = false;
  let behind = false;
  let ready = false;
  const cancellation = new AbortController();
  const planPage = (after: number) =>
    store.planReplayHistory(runId, after, REPLAY_BATCH, REPLAY_PAGE_BYTES);
  const sendPage = (after: number, plan: ReplayPagePlan) => {
    const { events, more } = store.replayHistory(
      runId,
      after,
      REPLAY_BATCH,
      REPLAY_PAGE_BYTES,
      observer.native,
      plan,
    );
    for (const event of events) {
      if (stream.closed) return false;
      if (stream.backlog() > REPLAY_HIGH_WATER) return true;
      observer.event(event);
    }
    return more;
  };
  const sendLarge = async (after: number, initial: ReplayPagePlan) => {
    const reservation = replayBudget(store).reserve(
      observer.subject,
      initial.bytes,
      cancellation.signal,
      stream.replayPressure,
      observer.owner,
    );
    const release = typeof reservation === 'function' ? reservation : await reservation;
    if (stream.closed) {
      release();
      return false;
    }
    let plan = initial;
    if (typeof reservation !== 'function') {
      try {
        // No payload was loaded while queued. Recheck access and the current page before reading.
        observer.revalidate();
        plan = planPage(after);
      } catch (error) {
        release();
        throw error;
      }
      if (plan.bytes > initial.bytes) {
        release();
        return true;
      }
      if (plan.bytes <= REPLAY_PAGE_BYTES) {
        release();
        return sendPage(after, plan);
      }
    }
    const detach = stream.onTransportClose(release);
    const more = sendPage(after, plan);
    // A conclusively drained stream can release early; a closing response still owns its writes.
    if (await stream.drained(0)) {
      detach();
      release();
    }
    return more;
  };
  const pump = async (defer = false) => {
    catchingUp = true;
    try {
      // Leave the commit observer with only a cursor, not a frame for each live connection.
      if (defer) {
        await nextTurn();
        if (stream.closed) return;
        observer.revalidate();
      }
      do {
        behind = false;
        for (;;) {
          if (stream.closed) return;
          if (stream.backlog() > REPLAY_HIGH_WATER && !(await stream.drained(REPLAY_HIGH_WATER)))
            return;
          const after = observer.cursor();
          const plan = planPage(after);
          // Drop the page before any await: a paused socket only retains its write queue.
          const more =
            plan.bytes > REPLAY_PAGE_BYTES ? await sendLarge(after, plan) : sendPage(after, plan);
          if (!more) break;
          if (!stream.closed && stream.backlog() <= REPLAY_HIGH_WATER) await nextTurn();
        }
      } while (behind && !stream.closed);
    } finally {
      catchingUp = false;
    }
  };
  const catchUp = (defer?: boolean) => {
    void pump(defer)
      .then(() => {
        if (ready || catchingUp) return;
        ready = true;
        observer.ready();
      })
      .catch(observer.error);
  };
  const live = (event: RunEvent) => {
    if (stream.closed || event.id <= observer.cursor()) return;
    if (catchingUp) {
      behind = true;
      return;
    }
    const defer = observer.native === true && isOversizedEvent(event);
    if (!defer && stream.backlog() <= REPLAY_HIGH_WATER) observer.event(event);
    else catchUp(defer);
  };
  store.events.on(runId, live);
  stream.onClose(() => {
    store.events.off(runId, live);
    cancellation.abort();
  });
  catchUp();
}
