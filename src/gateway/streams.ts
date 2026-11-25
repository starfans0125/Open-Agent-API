import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Auth } from './auth.js';
import { canonical, Fault } from '../core/util.js';

const WRITE_CHUNK_BYTES = 128 * 1024;
type Fragment = { parts: readonly Buffer[]; index: number; offset: number; release?: () => void };

export function revalidateObservation(auth: Auth, req: FastifyRequest): void {
  const current = auth.revalidate(req.headers.authorization);
  const scope = (p: typeof current) =>
    canonical({ owner: p.owner, agents: [...p.agents].sort(), scopes: [...p.scopes].sort() });
  if (scope(current) !== scope(req.principal))
    throw new Fault('authorization_changed', 'Reconnect using the current API key grants.', 403);
}

export function observeAuthorization(
  auth: Auth,
  req: FastifyRequest,
  invalid: (error: unknown) => void,
) {
  const check = ({ owner }: { owner: string }) => {
    if (owner !== req.principal.owner) return;
    try {
      revalidateObservation(auth, req);
    } catch (error) {
      invalid(error);
    }
  };
  auth.store.events.on('authorization', check);
  return () => auth.store.events.off('authorization', check);
}

export function openEventStream(
  req: FastifyRequest,
  reply: FastifyReply,
  auth: Auth,
  extra: Record<string, string> = {},
  bufferedBytes = 2 * 1024 * 1024,
  wireFormat: 'sse' | 'ndjson' | 'json' = 'sse',
  options: { heartbeatMs?: number; heartbeatFrame?: string; stallMs?: number } = {},
) {
  revalidateObservation(auth, req);
  const raw = reply.raw;
  const headers = Object.fromEntries(
    Object.entries(reply.getHeaders())
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        key.toLowerCase(),
        Array.isArray(value) ? value.join(', ') : String(value),
      ]),
  );
  let closed = false;
  let finishing = false;
  let transportDone = false;
  let pendingChunks: string[] = [];
  let pendingBytes = 0;
  let fragment: Fragment | undefined;
  let blocked = false;
  let flushScheduled = false;
  let watchdog: NodeJS.Timeout | undefined;
  let smallest = 0;
  let progressAt = 0;
  const cleanup = new Set<() => void>();
  const transportCleanup = new Set<() => void>();
  const drainObservers = new Set<(bytes: number) => void>();
  const stallMs = options.stallMs ?? 30_000;

  const resumeWrites = () => {
    blocked = false;
    flush();
    sampleBacklog(true);
  };
  const discardWrites = () => {
    pendingChunks = [];
    pendingBytes = 0;
    fragment?.release?.();
    fragment = undefined;
    blocked = false;
    raw.off('drain', resumeWrites);
  };
  const backpressure = () => {
    blocked = true;
    raw.once('drain', resumeWrites);
    watchBacklog();
  };
  function flush() {
    flushScheduled = false;
    if (transportDone || (closed && !finishing)) return;
    try {
      while (pendingBytes && !blocked) {
        if (!fragment) {
          const payload = pendingChunks.length === 1 ? pendingChunks[0]! : pendingChunks.join('');
          pendingChunks = [];
          if (pendingBytes <= WRITE_CHUNK_BYTES) {
            pendingBytes = 0;
            if (!raw.write(payload)) backpressure();
            break;
          }
          const buffer = Buffer.from(payload);
          pendingBytes = buffer.length;
          fragment = { parts: [buffer], index: 0, offset: 0 };
        }
        // Slice the encoded frame, not the SSE event. One large write otherwise hides partial
        // socket progress until Node finishes that entire write.
        const { parts, index, offset } = fragment;
        const buffer = parts[index]!;
        const end = Math.min(offset + WRITE_CHUNK_BYTES, buffer.length);
        const part = buffer.subarray(offset, end);
        pendingBytes -= part.length;
        if (end === buffer.length) {
          if (index + 1 === parts.length) {
            fragment.release?.();
            fragment = undefined;
          } else {
            fragment.index++;
            fragment.offset = 0;
          }
        } else fragment.offset = end;
        if (!raw.write(part)) backpressure();
      }
      if (finishing && !pendingBytes && !raw.writableEnded) raw.end();
    } catch {
      abortClose();
    }
  }

  const stopSending = () => {
    if (closed) return;
    closed = true;
    for (const dispose of cleanup) dispose();
    cleanup.clear();
  };

  const finishTransport = () => {
    if (transportDone) return;
    transportDone = true;
    stopSending();
    discardWrites();
    stopWatchdog();
    clearInterval(heartbeat);
    stopAuthorization();
    raw.off('finish', finishTransport);
    raw.off('close', finishTransport);
    for (const dispose of transportCleanup) dispose();
    transportCleanup.clear();
  };
  const abortClose = () => {
    if (transportDone) return;
    stopSending();
    finishing = false;
    discardWrites();
    stopWatchdog();
    raw.destroy();
  };

  const close = () => {
    if (closed) return;
    stopSending();
    finishing = true;
    flush();
    if (finishing && !transportDone && !raw.writableFinished) watchBacklog();
  };
  const revoke = () => {
    if (transportDone) return;
    // A clean EOF is safe only when there are no queued response bytes left to disclose.
    if (closed || raw.writableLength > 0) return abortClose();
    discardWrites();
    close();
  };

  const backlog = () => raw.writableLength + pendingBytes;
  const stopWatchdog = () => {
    clearInterval(watchdog);
    watchdog = undefined;
  };
  const sampleBacklog = (progress = false) => {
    if (transportDone) return;
    const bytes = backlog();
    for (const observe of drainObservers) observe(bytes);
    if (!blocked && !finishing && !drainObservers.size) {
      stopWatchdog();
      return;
    }
    const now = performance.now();
    if (progress || bytes < smallest) {
      smallest = bytes;
      progressAt = now;
    } else if (now - progressAt >= stallMs) abortClose();
  };
  const watchBacklog = () => {
    if (watchdog || transportDone) return;
    smallest = backlog();
    progressAt = performance.now();
    // Live writes, replay and terminal drain all share this connection's progress clock.
    watchdog = setInterval(sampleBacklog, Math.min(10, stallMs));
  };
  // 上限保护的是「客户端不读」：已经积压的字节超过上限才断开。单帧再大（例如带完整输出的
  // 终态帧），只要积压没有超限就照常写出，否则这一帧在任何一次连接里都发不出去。
  // 帧的大小本身由输出上限约束。
  const write = (value: string) => {
    if (closed) return false;
    if (backlog() > bufferedBytes) {
      abortClose();
      return false;
    }
    if (!value.length) return true;
    pendingChunks.push(value);
    pendingBytes += Buffer.byteLength(value);
    if (pendingBytes >= 16_384) {
      flush();
    } else if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(flush);
    }
    return !closed;
  };
  const writeEncoded = (
    load: () => { parts: readonly Buffer[]; release: () => void } | undefined,
  ) => {
    if (closed) return false;
    // Only take a shared frame when it can enter the queue without copying or overtaking text.
    if (pendingBytes) return undefined;
    if (backlog() > bufferedBytes) {
      abortClose();
      return false;
    }
    const frame = load();
    if (!frame) return undefined;
    const parts = frame.parts.filter((part) => part.length !== 0);
    if (!parts.length) {
      frame.release();
      return true;
    }
    pendingBytes = parts.reduce((bytes, part) => bytes + part.length, 0);
    fragment = { parts, index: 0, offset: 0, release: frame.release };
    flush();
    return !closed;
  };

  const stopAuthorization = observeAuthorization(auth, req, revoke);
  const heartbeatFrame =
    options.heartbeatFrame ??
    (wireFormat === 'ndjson' ? '{"t":"ping"}\n' : wireFormat === 'json' ? '\n' : ': heartbeat\n\n');
  const heartbeat = setInterval(() => {
    try {
      revalidateObservation(auth, req);
      write(heartbeatFrame);
    } catch {
      revoke();
    }
  }, options.heartbeatMs ?? 15000);

  const contentType =
    wireFormat === 'ndjson'
      ? 'application/x-ndjson; profile="uap/1"; charset=utf-8'
      : wireFormat === 'json'
        ? 'application/json; charset=utf-8'
        : 'text/event-stream; charset=utf-8';

  raw.once('finish', finishTransport);
  raw.once('close', finishTransport);
  try {
    reply.hijack();
    raw.writeHead(200, {
      ...headers,
      'content-type': contentType,
      'cache-control': 'no-store, no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
      ...extra,
    });
    raw.flushHeaders();
  } catch (error) {
    abortClose();
    finishTransport();
    throw error;
  }
  /**
   * 等积压降到 `lowWater` 以下（客户端读走了数据）。流关闭时返回 false；`stallMs` 内一个字节
   * 都没被读走时按慢客户端断开并返回 false。用于补发历史时按背压分批写。
   */
  const drained = (lowWater: number): Promise<boolean> => {
    flush();
    if (closed) return Promise.resolve(false);
    if (backlog() <= lowWater) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        drainObservers.delete(observe);
        cleanup.delete(onClosed);
        resolve(ok);
      };
      const onClosed = () => done(false);
      const observe = (bytes: number) => {
        if (bytes <= lowWater) done(true);
      };
      drainObservers.add(observe);
      cleanup.add(onClosed);
      watchBacklog();
    });
  };

  return {
    write,
    writeEncoded,
    close,
    backlog,
    drained,
    replayPressure: {
      stalledSince: () => {
        const bytes = backlog();
        if (watchdog && !transportDone && (blocked || finishing) && bytes >= smallest && bytes > 0)
          return progressAt;
        return undefined;
      },
      disconnect: abortClose,
    },
    get closed() {
      return closed;
    },
    onClose(dispose: () => void) {
      if (closed) dispose();
      else cleanup.add(dispose);
    },
    onTransportClose(dispose: () => void) {
      if (transportDone) dispose();
      else transportCleanup.add(dispose);
      return () => transportCleanup.delete(dispose);
    },
  };
}
