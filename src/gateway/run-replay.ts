import { setImmediate as nextTurn } from 'node:timers/promises';
import type { RunEvent } from '../core/contracts.js';
import type { Store } from '../store/store.js';
import type { openEventStream } from './streams.js';

const REPLAY_BATCH = 500;
const REPLAY_PAGE_BYTES = 256 * 1024;
const REPLAY_HIGH_WATER = 1024 * 1024;
const REPLAY_STALL_MS = 30_000;

type ReplayStream = Pick<
  ReturnType<typeof openEventStream>,
  'closed' | 'backlog' | 'drained' | 'onClose'
>;

/** Reads committed events by cursor; a stalled client never accumulates an in-memory event list. */
export function attachRunReplay(
  store: Pick<Store, 'events' | 'replayHistory'>,
  runId: string,
  stream: ReplayStream,
  observer: {
    cursor: () => number;
    event: (event: RunEvent) => void;
    ready: () => void;
    error: (error: unknown) => void;
  },
) {
  let catchingUp = false;
  let behind = false;
  const sendPage = () => {
    const { events, more } = store.replayHistory(
      runId,
      observer.cursor(),
      REPLAY_BATCH,
      REPLAY_PAGE_BYTES,
    );
    for (const event of events) {
      if (stream.closed) return false;
      if (stream.backlog() > REPLAY_HIGH_WATER) return true;
      observer.event(event);
    }
    return more;
  };
  const pump = async () => {
    if (catchingUp) {
      behind = true;
      return;
    }
    catchingUp = true;
    try {
      do {
        behind = false;
        for (;;) {
          if (stream.closed) return;
          if (
            stream.backlog() > REPLAY_HIGH_WATER &&
            !(await stream.drained(REPLAY_HIGH_WATER, REPLAY_STALL_MS))
          )
            return;
          // Drop the page before any await: a paused socket only retains its write queue.
          if (!sendPage()) break;
          if (!stream.closed && stream.backlog() <= REPLAY_HIGH_WATER) await nextTurn();
        }
      } while (behind && !stream.closed);
    } finally {
      catchingUp = false;
    }
  };
  const live = (event: RunEvent) => {
    if (stream.closed || event.id <= observer.cursor()) return;
    if (!catchingUp && stream.backlog() <= REPLAY_HIGH_WATER) observer.event(event);
    else void pump().catch(observer.error);
  };
  store.events.on(runId, live);
  stream.onClose(() => store.events.off(runId, live));
  void pump().then(observer.ready).catch(observer.error);
}
