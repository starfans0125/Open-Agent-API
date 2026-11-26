import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import {
  capabilitySchema,
  executionCapabilitiesSchema,
  type AgentDefinition,
  type FilePayload,
  type ImageMode,
  type AgentBundle,
  type NodeAdvertisement,
  type NodeCredential,
  type NodePolicy,
  type Work,
  type WorkEvent,
  type WorkResult,
} from '../core/contracts.js';
import { type Executor } from './worker.js';
import { connectWorker, noAnswer } from './worker-connection.js';
export { connectWorker };
import {
  permits,
  modelPlacement,
  permitsA2ATaskLookup,
  toolPlacement,
  workPlacement,
  workTarget,
  type PlacementReason,
} from './placement.js';
export { permits } from './placement.js';
export { advertisedExecution } from './advertised-execution.js';
import {
  Fault,
  boundedJson,
  checkAbort,
  faultOf,
  id,
  safeEqual,
  sha,
  deadlineTimer,
  coarseDelay,
} from '../core/util.js';
import { LIMITS } from '../core/limits.js';
import { isUncertainWhenStarted } from '../core/errors.js';
import { AcpAbortUsageFault } from '../core/acp-turn-usage.js';
import {
  checkWorkResult,
  parseNodeMessage,
  workerResultFault,
  NODE_HANDSHAKE_MS,
  type NodeCallKind,
  type NodeMessage,
} from './node-messages.js';
import type { ArtifactWriteStore } from '../store/large-artifacts.js';
import type { DispatchFence } from '../store/step-preparation.js';
import { IncomingArtifacts, ReceivedResultFault } from './artifact-transfer.js';
import { NodeAuthority } from './node-authority.js';
import {
  A2A_LOOKUP_MS,
  A2A_TASK_RECOVERY,
  type A2ATaskReceipt,
  type A2ATaskObservation,
} from '../core/a2a-receipt.js';

const advertisementSchema = z
  .object({
    nodeId: z.string(),
    providers: z.array(z.string()).max(100),
    // Built-in engines plus every enabled owner adapter (ACP presets alone exceed 30).
    natives: z.array(z.string()).max(128),
    capabilities: z.array(capabilitySchema).max(200),
    warm: z.array(z.string()).max(500),
    concurrency: z.number().int().min(1).max(64),
    execution: executionCapabilitiesSchema.optional(),
  })
  .strict();
type Emit = (event: WorkEvent) => Promise<Record<string, unknown> | void>;
type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  emit: Emit;
  signal: AbortSignal;
  abort: () => void;
  timer: NodeJS.Timeout;
  lease: NodeJS.Timeout;
  leaseId: string;
  deadline: number;
  finishing?: boolean;
  kind: NodeCallKind;
  a2aReceipts?: true;
  cancellation?: Fault;
  transfers?: IncomingArtifacts;
};
function send(socket: WebSocket, message: unknown): void {
  if (socket.readyState !== WebSocket.OPEN)
    throw new Fault('node_disconnected', 'Worker connection is closed.', 503);
  if (socket.bufferedAmount > LIMITS.nodeMessageBytes)
    throw new Fault('node_backpressure', 'Worker connection exceeded its buffer limit.', 503);
  socket.send(boundedJson(message, LIMITS.nodeMessageBytes));
}
/** 导出只为进程内测试能直接驱动它（替身 socket）；网关内只由 NodeHub 创建。 */
export class RemoteExecutor implements Executor {
  private pending = new Map<string, Pending>();
  private disconnected = false;
  private cleanups = new Set<Promise<void>>();
  lastSeen = Date.now();
  constructor(
    readonly socket: WebSocket,
    private advert: NodeAdvertisement,
    readonly leaseMs: number,
    readonly changed: (advertisement: NodeAdvertisement) => void,
    private readonly artifactStore?: ArtifactWriteStore,
  ) {
    socket.on('message', (bytes) => {
      const raw = bytes.toString();
      this.message(raw, Buffer.isBuffer(bytes) ? bytes.length : Buffer.byteLength(raw));
    });
    socket.once('close', () => this.disconnect());
  }
  disconnect(): void {
    if (this.disconnected) return;
    this.disconnected = true;
    for (const [id, pending] of this.pending) {
      const fault =
        pending.cancellation ??
        new Fault(
          'node_disconnected',
          'Worker disconnected or its trust was revoked; execution outcome may be unknown.',
          503,
        );
      this.rejectPending(id, pending, fault);
    }
    this.socket.terminate();
  }
  advertisement(): NodeAdvertisement {
    return this.advert;
  }
  private rejectPending(key: string, p: Pending, fault: Fault) {
    if (this.pending.get(key) !== p) return;
    const reason = p.finishing ? new ReceivedResultFault(fault) : fault;
    this.cleanup(key, reason);
    p.reject(reason);
  }
  private cleanup(requestId: string, reason?: Fault): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    clearInterval(p.lease);
    p.signal.removeEventListener('abort', p.abort);
    if (p.transfers) {
      const done = p.transfers.discard(reason);
      this.cleanups.add(done);
      void done.then(() => this.cleanups.delete(done));
    }
  }
  private cancel(requestId: string, fault: Fault): void {
    const p = this.pending.get(requestId);
    if (!p || p.cancellation) return;
    p.cancellation = fault;
    if (p.finishing) {
      // A valid terminal frame already acknowledged the worker slot. Only local publication remains.
      this.rejectPending(requestId, p, fault);
      return;
    }
    clearTimeout(p.timer);
    clearInterval(p.lease);
    // A sent cancellation is not evidence that the worker released its execution slot.
    p.timer = setTimeout(() => {
      if (p.kind === 'a2a_lookup') this.rejectPending(requestId, p, fault);
      else this.socket.terminate();
    }, this.leaseMs);
    try {
      send(this.socket, { type: 'cancel', id: requestId, leaseId: p.leaseId });
    } catch {
      if (p.kind === 'a2a_lookup') this.rejectPending(requestId, p, fault);
      else this.socket.terminate();
    }
  }
  /** 最近的线协议问题（拒绝的、忽略的消息），最多 50 条；只在内存，供诊断与测试。 */
  readonly protocolIssues: string[] = [];
  private note(issue: string): void {
    if (this.protocolIssues.push(issue.slice(0, 300)) > 50) this.protocolIssues.shift();
  }
  private refuse(issue: string): void {
    this.note(`closed: ${issue}`);
    this.socket.close(1008, 'Invalid protocol');
  }
  private message(raw: string, frameBytes: number): void {
    if (this.disconnected) return;
    // 每类上行消息都先过结构校验。
    let msg: NodeMessage;
    try {
      msg = parseNodeMessage(raw);
    } catch (error) {
      return this.refuse((error as Error).message);
    }
    try {
      if (msg.type === 'heartbeat') {
        this.lastSeen = Date.now();
        send(this.socket, { type: 'heartbeat_ack' });
        return;
      }
      if (msg.type === 'advertisement') {
        const next = advertisementSchema.parse({
          ...(msg.advertisement as object),
          execution: msg.execution,
        });
        this.changed(next);
        this.advert = next;
        this.lastSeen = Date.now();
        return;
      }
      if (msg.type === 'unknown') return this.note(`ignored message type ${msg.name}`);
      const key = msg.id;
      const p = this.pending.get(key);
      // 迟到、重复、租约不符或不是发给本节点的请求：照旧忽略（至多提交一次）。
      if (!p || msg.leaseId !== p.leaseId || p.finishing)
        return this.note(`ignored ${msg.type} for ${key}`);
      if (msg.type === 'artifact_chunk') {
        if (p.cancellation) return;
        if (!p.transfers) return this.refuse('Unexpected artifact transfer');
        void p.transfers
          .accept(msg)
          .then(() => {
            if (this.pending.get(key) === p && !p.cancellation && !p.finishing)
              send(this.socket, {
                type: 'artifact_ack',
                id: key,
                leaseId: p.leaseId,
                index: msg.index,
                offset: msg.offset,
              });
          })
          .catch((error) => {
            if (this.pending.get(key) === p && !p.finishing) this.cancel(key, faultOf(error));
          });
        return;
      }
      if (msg.type === 'event') {
        if (p.cancellation) return;
        const event = msg.event;
        if (event.type === 'a2a_receipt' && (!p.a2aReceipts || !msg.actionId))
          return this.refuse('Unexpected private A2A receipt');
        void p
          .emit(event)
          .then((answer) => {
            const answered =
              event.type === 'approval' ||
              event.type === 'client_tool' ||
              event.type === 'a2a_receipt';
            if (answered && this.pending.get(key) === p && !p.cancellation && !p.finishing)
              send(this.socket, {
                type: 'action',
                id: key,
                leaseId: p.leaseId,
                actionId: msg.actionId,
                answer: answer ?? noAnswer(event),
              });
          })
          .catch((e) => {
            if (this.pending.get(key) === p && !p.finishing) this.cancel(key, faultOf(e));
          });
        return;
      }
      if (p.cancellation || msg.error) {
        this.cleanup(key);
        return p.reject(workerResultFault(p.kind, msg.error, p.cancellation));
      }
      let result: unknown;
      try {
        result = checkWorkResult(p.kind, msg.result);
        if (
          !p.transfers &&
          (p.kind === 'native' || p.kind === 'tool') &&
          (result as { artifacts?: { transferIndex?: number }[] }).artifacts?.some(
            (a) => a.transferIndex !== undefined,
          )
        )
          throw new Error('Artifact transfer was not negotiated');
      } catch (error) {
        this.cleanup(key);
        // 节点声称执行完了、结果却不合规：外部效果未知，按 uncertain 拒绝并断开。
        p.reject(new Fault('invalid_protocol', 'Worker returned a malformed result.', 502, true));
        return this.refuse((error as Error).message);
      }
      const accept = () => {
        this.cleanup(key);
        p.resolve(result);
      };
      if (!p.transfers) return accept();
      const reject = (error: unknown) => {
        const fault =
          error instanceof Fault
            ? error
            : new Fault(
                'persistence_failed',
                'Could not publish transferred artifacts.',
                500,
                true,
              );
        this.rejectPending(key, p, fault);
      };
      p.finishing = true;
      try {
        const wait = p.transfers.finish(result, {
          frameBytes,
          accepted: accept,
          check: () => {
            if (
              this.disconnected ||
              this.pending.get(key) !== p ||
              this.socket.readyState !== WebSocket.OPEN ||
              Date.now() - this.lastSeen > this.leaseMs
            )
              throw new Fault(
                'node_disconnected',
                'Worker lease was lost before artifact publication.',
                503,
                true,
              );
            if (performance.now() >= p.deadline)
              throw new Fault(
                'work_timeout',
                'Worker result missed its publication deadline.',
                504,
                true,
              );
            if (p.signal.aborted)
              throw new Fault('cancelled', 'Worker result publication was cancelled.', 409, true);
          },
        });
        if (wait) void wait.catch(reject);
      } catch (error) {
        reject(error);
      }
    } catch (error) {
      this.refuse(`rejected ${msg.type}: ${(error as Error).message}`);
    }
  }
  private call(
    type: 'install' | 'execute' | 'a2a_lookup',
    payload: unknown,
    signal: AbortSignal,
    emit: Emit,
    timeoutMs: number,
    allowedNodes?: string[],
  ): Promise<unknown> {
    checkAbort(signal);
    if (this.disconnected)
      throw new Fault('node_disconnected', 'Worker is no longer trusted or connected.', 503);
    const requestId = id('rpc');
    const leaseId = id('lease');
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.cancel(requestId, new Fault('cancelled', 'Worker job cancellation requested.', 409));
      };
      const timer = setTimeout(() => {
        this.cancel(requestId, new Fault('work_timeout', 'Worker exceeded its deadline.', 504));
      }, timeoutMs);
      const lease = setInterval(
        () => {
          if (Date.now() - this.lastSeen > this.leaseMs) {
            this.socket.terminate();
            return;
          }
          try {
            send(this.socket, { type: 'renew', id: requestId, leaseId, leaseMs: this.leaseMs });
          } catch {
            this.socket.terminate();
          }
        },
        Math.max(50, this.leaseMs / 3),
      );
      lease.unref();
      const work = type === 'execute' ? (payload as Work) : undefined;
      const kind = work?.kind ?? (type === 'a2a_lookup' ? type : 'install');
      this.pending.set(requestId, {
        resolve,
        reject,
        signal,
        abort,
        emit,
        timer,
        lease,
        leaseId,
        deadline: performance.now() + timeoutMs,
        kind,
        ...(work?.kind === 'native' && work.a2aReceipts ? { a2aReceipts: true } : {}),
        ...((kind === 'native' || kind === 'tool') && this.artifactStore
          ? {
              transfers: new IncomingArtifacts(
                this.artifactStore,
                (payload as Work).context.owner,
                (payload as Work).context.runId,
                allowedNodes,
              ),
            }
          : {}),
      });
      signal.addEventListener('abort', abort, { once: true });
      try {
        send(this.socket, {
          protocol: 'oaa/1',
          type,
          id: requestId,
          leaseId,
          leaseMs: this.leaseMs,
          payload,
        });
      } catch (e) {
        this.cleanup(requestId);
        reject(e);
      }
    });
  }
  async install(bundle: AgentBundle, signal?: AbortSignal): Promise<void> {
    if (signal) checkAbort(signal);
    if (this.advert.warm.includes(bundle.digest)) return;
    const deadline = AbortSignal.timeout(30_000);
    await this.call(
      'install',
      bundle,
      signal ? AbortSignal.any([signal, deadline]) : deadline,
      async () => {},
      30_000,
    );
    this.advert.warm.push(bundle.digest);
  }
  async execute(
    work: Work,
    signal: AbortSignal,
    emit: Emit,
    allowedNodes?: string[],
  ): Promise<WorkResult> {
    let outbound = work;
    if (work.context && this.advert.execution?.traceContextVersion !== 1) {
      const { trace: _trace, subject: _subject, ...legacyContext } = work.context;
      outbound = { ...work, context: legacyContext };
    }
    if (
      outbound.kind === 'native' &&
      outbound.a2aReceipts &&
      this.advert.execution?.a2aTaskRecoveryVersion !== 1
    ) {
      const { a2aReceipts: _a2aReceipts, ...legacy } = outbound;
      outbound = legacy;
    }
    return (await this.call(
      'execute',
      outbound,
      signal,
      emit,
      work.kind === 'tool' ? work.binding.capability.timeoutMs : work.agent.limits.timeoutMs,
      allowedNodes,
    )) as WorkResult;
  }
  async lookupA2ATask(receipt: A2ATaskReceipt, signal: AbortSignal): Promise<A2ATaskObservation> {
    if (this.advert.execution?.a2aTaskRecoveryVersion !== 1)
      throw new Fault(
        'capability_unavailable',
        'The original worker cannot look up A2A tasks.',
        503,
      );
    return (await this.call(
      'a2a_lookup',
      receipt,
      signal,
      async () => {},
      A2A_LOOKUP_MS + 1_000,
    )) as A2ATaskObservation;
  }
  async close(): Promise<void> {
    this.disconnect();
    await Promise.all(this.cleanups);
  }
}

type NodeState = {
  credential: NodeCredential;
  executor: Executor;
  active: number;
  averageMs: number;
  successes: number;
  failures: number;
  targets: Map<string, TargetHealth>;
  connectedAt: number;
};
type TargetHealth = {
  averageMs: number;
  successes: number;
  failures: number;
  cooldownUntil: number;
  active: number;
  cancelled: number;
};
export type CandidateReport = {
  node_id: string;
  eligible: boolean;
  available: boolean;
  active: number;
  capacity: number;
  wait_ms: number;
  estimated_ms: number;
  reasons: { code: string; message: string }[];
};
export type AvailabilityReport = {
  available: boolean;
  ready: boolean;
  status: 'ready' | 'degraded' | 'busy' | 'cooling_down' | 'unavailable';
  candidates: CandidateReport[];
  tools: {
    name: string;
    required: boolean;
    available: boolean;
    nodes: string[];
    reasons: { code: string; message: string }[];
  }[];
  toolNames: string[];
  reasons: { code: string; message: string }[];
};
type Job = {
  work: Work;
  bundle: AgentBundle;
  emit: Emit;
  signal: AbortSignal;
  queuedAt: number;
  preferred?: string;
  resolve: (v: { result: WorkResult; nodeId: string; executionMs: number }) => void;
  reject: (e: unknown) => void;
  onStart?: (nodeId: string, fence: DispatchFence) => void | Promise<void>;
  requireStartReceipt?: boolean;
  onDispatched?: (at: number) => undefined;
  checkRequest?: (work: Work) => undefined;
  abort: () => void;
};
function requireSynchronousProof(result: unknown) {
  if (result === undefined) return;
  void Promise.resolve(result).catch(() => {});
  throw new Fault('invalid_step_checkpoint', 'The final dispatch check must be synchronous.', 409);
}
function timingObserverFailed() {
  process.emitWarning('A dispatch timing observer failed.', { code: 'OAA_DISPATCH_OBSERVER' });
}
export class NodeHub {
  readonly nodes = new Map<string, NodeState>();
  readonly events = new EventEmitter();
  private queue: Job[] = [];
  private served = new Map<string, number>();
  private locks = new Set<string>();
  private closing = false;
  private wakeTimer: NodeJS.Timeout | undefined;
  private wakeAt = Infinity;
  private heartbeatTimer: NodeJS.Timeout;
  readonly authority: NodeAuthority;
  private peers = new Map<WebSocket, string>();
  private retiring = new Set<Promise<void>>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.nodeMessageBytes });
  constructor(
    readonly credentials: NodeCredential[],
    readonly leaseMs = 15_000,
    policies: NodePolicy[] = [],
    private readonly artifactStore?: ArtifactWriteStore,
  ) {
    if (new Set(credentials.map((c) => c.nodeId)).size !== credentials.length)
      throw new Fault(
        'node_credentials_conflict',
        'Node credentials must have unique identities.',
        409,
      );
    this.authority = new NodeAuthority(credentials, policies);
    this.heartbeatTimer = setInterval(
      () => {
        for (const node of this.nodes.values())
          if (
            node.executor instanceof RemoteExecutor &&
            Date.now() - node.executor.lastSeen > this.leaseMs
          )
            this.retireRemote(node.credential.nodeId, node.executor);
      },
      Math.max(50, this.leaseMs / 3),
    );
    this.heartbeatTimer.unref();
  }
  addLocal(credential: NodeCredential, executor: Executor): void {
    this.authority.requireLocalIdentity(credential.nodeId);
    this.register(credential, executor);
  }
  policy(nodeId: string): NodePolicy['state'] {
    return this.authority.state(nodeId);
  }
  fencePolicy(nodeId: string, owner: string, blocked: boolean): void {
    this.authority.fence(nodeId, blocked);
    this.notifyChange(owner);
    this.pump();
  }
  /**
   * Announce a node-state change that happened outside the hub (e.g. a local backend toggle).
   * `change` listeners receive the owner when it is known; undefined means "any owner".
   */
  notifyChange(owner?: string): void {
    this.events.emit('change', owner);
  }
  isLocal(nodeId: string): boolean {
    const node = this.nodes.get(nodeId);
    return !!node && !(node.executor instanceof RemoteExecutor);
  }
  a2aReceiptWorker(id: string): string | undefined {
    const node = this.nodes.get(id);
    if (!node?.executor.lookupA2ATask) return undefined;
    const { nodeId, owner, token } = node.credential;
    const local = !(node.executor instanceof RemoteExecutor);
    return sha(JSON.stringify([local, nodeId, owner, token]));
  }
  async lookupA2ATask(
    owner: string,
    agent: AgentDefinition,
    source: { nodeId: string; worker: string; receipt: A2ATaskReceipt },
    signal: AbortSignal,
  ): Promise<A2ATaskObservation> {
    checkAbort(signal);
    const node = this.nodes.get(source.nodeId);
    const unavailable = () =>
      new Fault(
        'capability_unavailable',
        'The original authorized A2A worker is not available.',
        503,
      );
    if (
      this.closing ||
      this.policy(source.nodeId) !== 'active' ||
      !node?.executor.lookupA2ATask ||
      this.a2aReceiptWorker(source.nodeId) !== source.worker
    )
      throw unavailable();
    const advertisement = node.executor.advertisement();
    const participant = { credential: node.credential, advertisement };
    if (!permitsA2ATaskLookup(owner, agent, source.receipt.adapter, participant))
      throw unavailable();
    if (node.active >= advertisement.concurrency)
      throw new Fault('queue_full', 'The original worker has no free lookup slot.', 429);
    node.active++;
    try {
      const result = await node.executor.lookupA2ATask(source.receipt, signal);
      checkAbort(signal);
      if (this.policy(source.nodeId) !== 'active' || this.nodes.get(source.nodeId) !== node)
        throw unavailable();
      return result;
    } finally {
      node.active--;
      this.pump();
    }
  }
  applyPolicy(policy: NodePolicy) {
    if (this.isLocal(policy.nodeId))
      throw new Fault(
        'local_node_policy',
        'Remote credential controls cannot change the local worker.',
        409,
      );
    this.authority.apply(policy);
    const node = this.nodes.get(policy.nodeId);
    const affected = node?.active ?? 0;
    if (policy.state === 'revoked') {
      // Remove scheduling authority and ignore future frames before asynchronous socket close.
      if (node?.executor instanceof RemoteExecutor) this.retireRemote(policy.nodeId, node.executor);
      for (const [socket, nodeId] of this.peers) if (nodeId === policy.nodeId) socket.terminate();
    }
    this.events.emit('change', policy.owner);
    this.pump();
    return { affected_jobs: affected, disconnected: policy.state === 'revoked' };
  }
  private retireRemote(nodeId: string, executor: RemoteExecutor) {
    if (this.nodes.get(nodeId)?.executor !== executor) return;
    this.nodes.delete(nodeId);
    // A retired worker is no longer selectable, but cleanup still needs the live catalog.
    const drained = executor.close();
    this.retiring.add(drained);
    const release = () => this.retiring.delete(drained);
    void drained.then(release, release);
  }
  private admissionReasons(nodeId: string): PlacementReason[] {
    const state = this.policy(nodeId);
    return state === 'active'
      ? []
      : [
          {
            code: state === 'draining' ? 'node_draining' : 'node_revoked',
            message: 'The node is not accepting new execution work.',
          },
        ];
  }
  private validateAdvertisement(
    credential: NodeCredential,
    raw: NodeAdvertisement,
  ): NodeAdvertisement {
    const advert = advertisementSchema.parse(raw);
    if (
      advert.nodeId !== credential.nodeId ||
      advert.capabilities.some(
        (c) =>
          !permits(credential.capabilities, c.id) || (c.nodeId && c.nodeId !== credential.nodeId),
      )
    )
      throw new Fault('node_scope_denied', 'Node advertisement exceeds its grant.', 403);
    return advert;
  }
  private register(credential: NodeCredential, executor: Executor): void {
    this.validateAdvertisement(credential, executor.advertisement());
    if (this.nodes.has(credential.nodeId))
      throw new Fault(
        'node_already_connected',
        'A node with this identity is already connected.',
        409,
      );
    this.nodes.set(credential.nodeId, {
      credential,
      executor,
      active: 0,
      averageMs: 0,
      successes: 0,
      failures: 0,
      targets: new Map(),
      connectedAt: Date.now(),
    });
    this.events.emit('change', credential.owner);
    this.pump();
  }
  upgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    const nodeId = String(req.headers['x-oaa-node-id'] ?? '');
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const credential = this.credentials.find(
      (c) =>
        c.nodeId === nodeId &&
        (c.token.startsWith('sha256:')
          ? safeEqual(c.token.slice(7), sha(token))
          : safeEqual(c.token, token)),
    );
    if (!credential || this.closing || this.policy(nodeId) === 'revoked') {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    if (this.authority.isFenced(nodeId)) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.peers.set(ws, nodeId);
      ws.once('close', () => this.peers.delete(ws));
      const timeout = setTimeout(() => ws.close(1008, 'Handshake timeout'), NODE_HANDSHAKE_MS);
      ws.once('message', (bytes) => {
        clearTimeout(timeout);
        try {
          if (
            this.closing ||
            !this.credentials.includes(credential) ||
            this.authority.isFenced(nodeId) ||
            this.policy(nodeId) === 'revoked'
          )
            throw new Error('Node access changed before handshake completion');
          const msg = JSON.parse(bytes.toString());
          if (msg.type !== 'hello' || msg.protocol !== 'oaa/1')
            throw new Error('Protocol mismatch');
          const advert = advertisementSchema.parse({
            ...msg.advertisement,
            ...(msg.execution ? { execution: msg.execution } : {}),
          });
          const executor = new RemoteExecutor(
            ws,
            advert,
            this.leaseMs,
            (next) => {
              this.validateAdvertisement(credential, next);
              queueMicrotask(() => {
                this.events.emit('change', credential.owner);
                this.pump();
              });
            },
            this.artifactStore,
          );
          this.register(credential, executor);
          send(ws, {
            type: 'welcome',
            protocol: 'oaa/1',
            leaseMs: this.leaseMs,
            features: [
              'execution-capabilities-v1',
              'byok-v1',
              'sandbox-v1',
              'provider-turn-v1',
              'client-tools-v1',
              'image-input-v1',
              'model-catalog-v1',
              'agent-policy-v1',
              'tool-free-reasoning-v1',
              'trace-context-v1',
              'conversion-profiles-v1',
              A2A_TASK_RECOVERY,
              ...(this.artifactStore ? ['artifact-chunks-v1'] : []),
            ],
          });
          ws.once('close', () => {
            this.retireRemote(nodeId, executor);
            this.events.emit('change', credential.owner);
            this.pump();
          });
        } catch {
          ws.close(1008, 'Invalid or duplicate node');
        }
      });
      ws.once('close', () => clearTimeout(timeout));
      ws.on('error', () => {});
    });
  }
  /**
   * Why a run's current work is still waiting for a node, if it is. Position and `ahead` count
   * only the same owner's queued work; the estimate is a rough hint, not a commitment.
   */
  waiting(
    runId: string,
    owner: string,
  ):
    | {
        position: number;
        ahead: number;
        reason: 'node_busy' | 'cooling_down' | 'unknown';
        estimated_start_ms: number | null;
      }
    | undefined {
    const index = this.queue.findIndex((job) => job.work.context.runId === runId);
    if (index === -1) return undefined;
    const job = this.queue[index]!;
    let ahead = 0;
    for (let i = 0; i < index; i++) if (this.queue[i]!.work.context.owner === owner) ahead++;
    const now = Date.now();
    const target = workTarget(job.work);
    const nodes = [...this.nodes.values()].filter((n) => this.eligible(job, n));
    const cooldown = (n: NodeState) => n.targets.get(target)?.cooldownUntil ?? 0;
    const ready = nodes.filter(
      (n) => cooldown(n) <= now && n.active < n.executor.advertisement().concurrency,
    );
    if (!nodes.length || ready.length)
      return { position: ahead + 1, ahead, reason: 'unknown', estimated_start_ms: null };
    if (nodes.every((n) => cooldown(n) > now))
      return {
        position: ahead + 1,
        ahead,
        reason: 'cooling_down',
        estimated_start_ms: Math.max(0, Math.min(...nodes.map(cooldown)) - now),
      };
    const typical = nodes
      .filter((n) => cooldown(n) <= now)
      .map((n) => {
        const health = n.targets.get(target);
        return health?.successes
          ? Math.max(1, health.averageMs)
          : target.startsWith('tool:')
            ? 50
            : 1000;
      });
    return {
      position: ahead + 1,
      ahead,
      reason: 'node_busy',
      estimated_start_ms: Math.round(Math.min(...typical)),
    };
  }
  inventory(owner: string): Record<string, unknown>[] {
    return [...this.nodes.values()]
      .filter((n) => n.credential.owner === owner)
      .map((n) => ({
        ...n.executor.advertisement(),
        agent_grants: [...n.credential.agents],
        capability_grants: [...n.credential.capabilities],
        active: n.active,
        average_ms: n.averageMs,
        successes: n.successes,
        failures: n.failures,
        targets: [...n.targets].map(([target, h]) => ({ target, ...h })),
        connected_at: n.connectedAt,
        admission_state: this.policy(n.credential.nodeId),
        accepting: this.policy(n.credential.nodeId) === 'active',
        ...(this.authority.isFenced(n.credential.nodeId) ? { policy_confirmed: false } : {}),
        local: !(n.executor instanceof RemoteExecutor),
        drained:
          !this.authority.isFenced(n.credential.nodeId) &&
          this.policy(n.credential.nodeId) === 'draining' &&
          n.active === 0,
      }));
  }
  releaseRun(runId: string): void {
    this.served.delete(runId);
  }
  supports(
    owner: string,
    agent: AgentBundle['agent'],
    provider = agent.provider,
    model = agent.model,
  ): boolean {
    return this.availability(owner, { ...agent, provider, model }).available;
  }
  availability(
    owner: string,
    agent: AgentDefinition,
    files: Pick<FilePayload, 'allowedNodes'>[] = [],
    preferred?: string,
    digest = '',
    byok = false,
    sandbox = false,
    providerState = false,
    clientTools = false,
    images?: ImageMode,
  ): AvailabilityReport {
    const nodes = [...this.nodes.values()].filter(
      (n) => n.credential.owner === owner && permits(n.credential.agents, agent.id),
    );
    const advertisements = new Map(nodes.map((n) => [n, n.executor.advertisement()]));
    const request = { owner, agent, files, preferred, byok, sandbox, providerState, clientTools };
    const placed = { ...request, images };
    const tools = agent.tools.map((binding) => {
      const inspected = nodes.map((n) => ({
        n,
        reasons: [
          ...this.admissionReasons(n.credential.nodeId),
          ...toolPlacement(
            request,
            { credential: n.credential, advertisement: advertisements.get(n)! },
            binding,
          ),
        ],
      }));
      const capable = inspected.filter((x) => !x.reasons.length);
      return {
        name: binding.name,
        required: binding.required === true,
        available: capable.length > 0,
        nodes: capable.map((x) => x.n.credential.nodeId),
        reasons: capable.length ? [] : dedupeReasons(inspected.flatMap((x) => x.reasons)),
      };
    });
    const toolNames = tools.filter((t) => t.available).map((t) => t.name);
    const target = `${agent.engine === 'kernel' ? 'model' : 'native'}:${agent.engine}:${agent.provider}:${agent.model}`;
    const candidates = nodes.map((n) => {
      const advert = advertisements.get(n)!;
      const constraints = [
        ...this.admissionReasons(n.credential.nodeId),
        ...modelPlacement(placed, { credential: n.credential, advertisement: advert }, toolNames),
      ];
      const health = n.targets.get(target);
      const wait = Math.max(0, (health?.cooldownUntil ?? 0) - Date.now());
      const reasons: { code: string; message: string }[] = [...constraints];
      if (wait)
        reasons.push({
          code: 'target_cooling_down',
          message: 'Only this execution target is cooling down after upstream throttling.',
        });
      if (n.active >= advert.concurrency)
        reasons.push({
          code: 'node_busy',
          message: 'All worker slots are occupied; accepted work will queue.',
        });
      return {
        node_id: n.credential.nodeId,
        eligible: constraints.length === 0,
        available: constraints.length === 0 && wait === 0,
        active: n.active,
        capacity: advert.concurrency,
        wait_ms: wait,
        estimated_ms: this.estimate(
          n,
          target,
          digest,
          files.reduce(
            (sum, f) =>
              sum +
              ('content' in f && typeof f.content === 'string'
                ? f.content.length
                : 'bytes' in f && typeof f.bytes === 'number'
                  ? Math.ceil(f.bytes / 3) * 4
                  : 0),
            0,
          ),
          advert,
        ),
        reasons,
      };
    });
    candidates.sort(
      (a, b) =>
        Number(b.available) - Number(a.available) ||
        a.estimated_ms - b.estimated_ms ||
        a.node_id.localeCompare(b.node_id),
    );
    const missingRequired = tools.filter((t) => t.required && !t.available);
    const available = !missingRequired.length && candidates.some((c) => c.available);
    const reasons = dedupeReasons([
      ...(nodes.length
        ? []
        : [{ code: 'no_online_nodes', message: 'No authorized worker is online.' }]),
      ...(!candidates.some((c) => c.available) ? candidates.flatMap((c) => c.reasons) : []),
      ...missingRequired.map((t) => ({
        code: 'required_tool_unavailable',
        message: `Required tool ${t.name} has no eligible executor.`,
      })),
    ]);
    const missingOptional = tools.some((t) => !t.required && !t.available);
    const status: AvailabilityReport['status'] = !available
      ? candidates.some((c) => c.eligible && c.wait_ms > 0) && !missingRequired.length
        ? 'cooling_down'
        : 'unavailable'
      : missingOptional
        ? 'degraded'
        : candidates.every((c) => !c.available || c.active >= c.capacity)
          ? 'busy'
          : 'ready';
    return {
      available,
      ready: available && !missingOptional,
      status,
      candidates,
      tools,
      toolNames,
      reasons,
    };
  }
  private eligible(job: Job, node: NodeState, allowDraining = false): boolean {
    const state = this.policy(node.credential.nodeId);
    if (state !== 'active' && !(allowDraining && state === 'draining')) return false;
    return (
      workPlacement(
        job.work,
        job.bundle.agent,
        { credential: node.credential, advertisement: node.executor.advertisement() },
        job.preferred,
      ).length === 0
    );
  }
  execute(
    work: Work,
    bundle: AgentBundle,
    signal: AbortSignal,
    emit: Emit,
    options: Pick<
      Job,
      'preferred' | 'onStart' | 'requireStartReceipt' | 'onDispatched' | 'checkRequest'
    > = {},
  ): Promise<{ result: WorkResult; nodeId: string; executionMs: number }> {
    checkAbort(signal);
    if (this.closing) throw new Fault('shutting_down', 'Gateway is shutting down.', 503);
    if (this.queue.length >= LIMITS.nodeQueueLength)
      throw new Fault('queue_full', 'Node queue is full.', 429);
    return new Promise((resolve, reject) => {
      const job: Job = {
        work,
        bundle,
        emit,
        signal,
        resolve,
        reject,
        queuedAt: Date.now(),
        ...options,
        abort: () => {
          this.queue = this.queue.filter((j) => j !== job);
          signal.removeEventListener('abort', job.abort);
          reject(new Fault('cancelled', 'Queued work cancelled.', 409));
        },
      };
      signal.addEventListener('abort', job.abort, { once: true });
      this.queue.push(job);
      this.pump();
    });
  }
  private pump(): void {
    if (this.closing) return;
    clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    this.wakeAt = Infinity;
    this.queue.sort(
      (a, b) =>
        (this.served.get(a.work.context.runId) ?? 0) -
        (Date.now() - a.queuedAt) / 1000 -
        ((this.served.get(b.work.context.runId) ?? 0) - (Date.now() - b.queuedAt) / 1000),
    );
    for (const job of [...this.queue]) {
      if (job.signal.aborted) {
        job.abort();
        continue;
      }
      const candidates = [...this.nodes.values()].filter((n) => this.eligible(job, n));
      if (!candidates.length) {
        const draining = [...this.nodes.values()].some(
          (n) => this.policy(n.credential.nodeId) === 'draining' && this.eligible(job, n, true),
        );
        this.queue = this.queue.filter((j) => j !== job);
        job.signal.removeEventListener('abort', job.abort);
        job.reject(
          new Fault(
            draining ? 'node_draining' : 'capability_unavailable',
            draining
              ? 'An otherwise eligible node is draining. Restore capacity before explicitly resuming this checkpoint.'
              : 'No authorized online node satisfies the model, capability, and data-placement requirements.',
            503,
          ),
        );
        continue;
      }
      const lock =
        job.work.kind === 'tool' && job.work.binding.capability.effect !== 'read'
          ? `${job.work.context.owner}:${job.work.binding.capability.resourceKey ?? job.work.binding.capability.id}`
          : undefined;
      if (lock && this.locks.has(lock)) continue;
      const available = candidates.filter(
        (n) =>
          n.active < n.executor.advertisement().concurrency &&
          (n.targets.get(workTarget(job.work))?.cooldownUntil ?? 0) <= Date.now(),
      );
      if (!available.length) {
        for (const n of candidates) {
          const until = n.targets.get(workTarget(job.work))?.cooldownUntil ?? 0;
          if (until > Date.now()) this.wakeAt = Math.min(this.wakeAt, until);
        }
        continue;
      }
      available.sort((a, b) => this.score(job, a) - this.score(job, b));
      const node = available[0]!;
      this.queue = this.queue.filter((j) => j !== job);
      job.signal.removeEventListener('abort', job.abort);
      node.active++;
      const health = this.targetHealth(node, workTarget(job.work));
      health.active++;
      if (lock) this.locks.add(lock);
      this.served.set(job.work.context.runId, (this.served.get(job.work.context.runId) ?? 0) + 1);
      this.events.emit('change', node.credential.owner);
      void this.dispatch(job, node).finally(() => {
        node.active--;
        health.active--;
        if (lock) this.locks.delete(lock);
        this.events.emit('change', node.credential.owner);
        this.pump();
      });
    }
    if (this.queue.length && Number.isFinite(this.wakeAt)) {
      // coarseDelay: see util.ts (an unref'd timer re-armed with exact durations leaks).
      this.wakeTimer = setTimeout(() => this.pump(), coarseDelay(this.wakeAt - Date.now() + 1));
      this.wakeTimer.unref();
    }
  }
  private targetHealth(node: NodeState, key: string): TargetHealth {
    let health = node.targets.get(key);
    if (!health) {
      health = {
        averageMs: 0,
        successes: 0,
        failures: 0,
        cooldownUntil: 0,
        active: 0,
        cancelled: 0,
      };
      node.targets.set(key, health);
    }
    return health;
  }
  private estimate(
    node: NodeState,
    target: string,
    digest: string,
    bytes: number,
    advert = node.executor.advertisement(),
  ): number {
    const baseline = target.startsWith('tool:') ? 50 : 1000;
    const own = node.targets.get(target);
    const execution = own?.successes ? Math.max(1, own.averageMs) : baseline;
    const queued =
      [...node.targets].reduce(
        (sum, [key, h]) =>
          sum +
          h.active * (h.successes ? Math.max(1, h.averageMs) : key.startsWith('tool:') ? 50 : 1000),
        0,
      ) / advert.concurrency;
    return execution + queued + (advert.warm.includes(digest) ? 0 : 25) + bytes / 100_000;
  }
  private score(job: Job, node: NodeState): number {
    return this.estimate(
      node,
      workTarget(job.work),
      job.bundle.digest,
      job.work.context.files.reduce((sum, f) => sum + f.content.length, 0),
    );
  }
  private async dispatch(job: Job, node: NodeState): Promise<void> {
    const start = Date.now();
    let started = false;
    let installing = false;
    let handoffOpen = true;
    const health = this.targetHealth(node, workTarget(job.work));
    let executionStart = Date.now();
    let executionDeadline: AbortSignal | undefined;
    const check = () => {
      if (!handoffOpen)
        throw new Fault(
          'invalid_step_checkpoint',
          'This dispatch is no longer awaiting preparation.',
          409,
        );
      checkAbort(job.signal);
      if (this.closing) throw new Fault('shutting_down', 'Gateway is shutting down.', 503);
      const id = node.credential.nodeId,
        state = this.policy(id);
      if (state !== 'active')
        throw new Fault(
          state === 'draining' ? 'node_draining' : 'node_disconnected',
          'Node stopped accepting work before execution.',
          503,
        );
      if (
        node.executor instanceof RemoteExecutor &&
        (node.executor.socket.readyState !== WebSocket.OPEN ||
          Date.now() - node.executor.lastSeen > this.leaseMs)
      )
        this.retireRemote(id, node.executor);
      if (this.nodes.get(id) !== node)
        throw new Fault(
          'node_disconnected',
          'The selected worker is no longer connected under its lease.',
          503,
        );
    };
    try {
      check();
      installing = true;
      await node.executor.install(job.bundle, job.signal);
      installing = false;
      check();
      const proofs: (() => undefined)[] = [];
      const registered = job.onStart?.(node.credential.nodeId, {
        nodeId: node.credential.nodeId,
        check,
        verifyAtHandoff: (proof) => {
          if (handoffOpen) proofs.push(proof);
        },
      });
      if (registered) await registered;
      // A wait or a reentrant start observer may have cancelled, replaced or drained this node.
      check();
      if (!this.eligible(job, node))
        throw new Fault(
          'capability_unavailable',
          'The selected worker no longer satisfies this dispatch.',
          503,
        );
      if (job.requireStartReceipt && !proofs.length)
        throw new Fault('invalid_step_checkpoint', 'No confirmed start receipt was supplied.', 409);
      for (const proof of [...proofs]) requireSynchronousProof(proof());
      if (job.checkRequest) requireSynchronousProof(job.checkRequest(job.work));
      check();
      handoffOpen = false;
      executionStart = Date.now();
      // A clearable timer: AbortSignal.timeout would keep every finished job alive until its
      // (default 30-minute) deadline fired.
      const timer = deadlineTimer(
        job.work.kind === 'tool'
          ? job.work.binding.capability.timeoutMs
          : job.work.agent.limits.timeoutMs,
      );
      executionDeadline = timer.signal;
      const signal = AbortSignal.any([job.signal, executionDeadline]);
      let result: WorkResult;
      try {
        let execution: Promise<WorkResult>;
        try {
          started = true;
          execution =
            node.executor instanceof RemoteExecutor
              ? node.executor.execute(job.work, signal, job.emit, job.bundle.agent.allowedNodes)
              : node.executor.execute(job.work, signal, job.emit);
        } finally {
          // A refused preflight is not a model dispatch. Never call an observer between the last guard and send.
          try {
            const observed: unknown = job.onDispatched?.(executionStart);
            if (observed !== undefined) void Promise.resolve(observed).catch(timingObserverFailed);
          } catch {
            timingObserverFailed();
          }
        }
        result = await execution;
      } finally {
        timer.clear();
      }
      node.successes++;
      const executionMs = Date.now() - executionStart;
      health.successes++;
      health.averageMs = health.averageMs
        ? health.averageMs * 0.8 + executionMs * 0.2
        : executionMs;
      if (health.cooldownUntil <= Date.now()) health.cooldownUntil = 0;
      node.averageMs = node.averageMs
        ? node.averageMs * 0.8 + (Date.now() - start) * 0.2
        : Date.now() - start;
      job.resolve({ result, nodeId: node.credential.nodeId, executionMs });
    } catch (error) {
      handoffOpen = false;
      let fault = faultOf(error);
      if (executionDeadline?.aborted && !job.signal.aborted) {
        const timeout = new Fault('work_timeout', 'Execution exceeded its deadline.', 504);
        fault =
          fault instanceof AcpAbortUsageFault
            ? new AcpAbortUsageFault(timeout, fault.usage)
            : fault instanceof ReceivedResultFault
              ? new ReceivedResultFault(timeout)
              : timeout;
      }
      if (fault.code === 'cancelled' && job.signal.aborted) health.cancelled++;
      else if (started || installing) {
        node.failures++;
        health.failures++;
      }
      if ((started || installing) && fault.code === 'upstream_rate_limited') {
        health.cooldownUntil = Date.now() + 5000;
      }
      if (
        started &&
        (job.work.kind === 'native' ||
          (job.work.kind === 'tool' &&
            ['write', 'unknown'].includes(job.work.binding.capability.effect))) &&
        isUncertainWhenStarted(fault.code)
      )
        fault.uncertain = true;
      job.reject(fault);
    }
  }
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.wakeTimer);
    for (const j of [...this.queue]) j.abort();
    for (const n of this.nodes.values()) await n.executor.close();
    for (const socket of this.peers.keys()) socket.terminate();
    this.peers.clear();
    this.nodes.clear();
    this.wss.close();
    await Promise.all(this.retiring);
  }
}
function dedupeReasons(
  reasons: { code: string; message: string }[],
): { code: string; message: string }[] {
  return [...new Map(reasons.map((r) => [`${r.code}:${r.message}`, r])).values()];
}
