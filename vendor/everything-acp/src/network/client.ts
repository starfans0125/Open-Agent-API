import * as acp from '@agentclientprotocol/sdk';
import { createHttpStream } from '@agentclientprotocol/sdk/experimental/http-client';
import { Readable, Writable } from 'node:stream';
import type { Peer } from '../recipe-schema.js';
import type { LinkTrace, Turn } from '../types.js';
import { AdapterError, abortable, throwIfAborted } from '../types.js';
import { VERSION } from '../version.js';
import { BoundedText } from '../bounded-text.js';
import { handshakeEvidence, requireAgentName, validExpectedAgent, type HandshakeEvidence } from '../handshake.js';
import { endpointHash, RECEIPT_KEY, receiptFile, receiptId, receiptStatus, type TaskReceipt, type TaskReceiptStatus } from './receipts.js';

export const TRACE_KEY = 'everythingacp.linkTrace';
export const RESULT_MODE_KEY = 'everythingacp.resultMode';
export const LINK_CAPABILITY_KEY = 'everythingacp.links';

export function peerHeaders(peer: Pick<Peer, 'tokenEnv'>): Record<string, string> {
  const token = process.env[peer.tokenEnv];
  if (!token) throw new AdapterError('auth_required', `Set ${peer.tokenEnv} before connecting to this node.`);
  return { Authorization: `Bearer ${token}` };
}

export function remoteStream(peer: Pick<Peer, 'url' | 'tokenEnv'>): acp.Stream {
  const endpoint = new URL(peer.url);
  return createHttpStream(endpoint.href, { headers: peerHeaders(peer), cookies: 'omit', maxMessageBytes: 4_000_000,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== endpoint.origin) throw new Error('ACP transport attempted to leave its configured origin.');
      return fetch(input, { ...init, redirect: 'error' });
    },
  });
}

export interface RemoteResult { text: string; stopReason: acp.StopReason; agent: string; peerId:string; handshake:HandshakeEvidence }
type TaskPeer = Pick<Peer,'id'|'url'|'tokenEnv'|'expectAgent'>;
export interface RemoteCall {
  prompt: string;
  signal: AbortSignal;
  permission: Turn['permission'];
  trace?: LinkTrace;
  resultMode?: 'passthrough';
  maxOutputBytes?: number;
  onUpdate?: (update: acp.SessionNotification['update']) => Promise<void>;
  /** Runs before the prompt is sent. A failure to store the receipt aborts submission. */
  onReceipt?: (receipt: TaskReceipt) => Promise<void>;
}

export async function callRemote(peer: TaskPeer, call: RemoteCall): Promise<RemoteResult> {
  throwIfAborted(call.signal);
  if (peer.expectAgent !== undefined && !validExpectedAgent(peer.expectAgent)) throw new AdapterError('invalid_input','Expected a nonblank peer name of at most 4096 UTF-8 bytes.');
  return exchangeRemoteTask(peer,call,remoteStream(peer));
}

export async function exchangeRemoteTask(peer: TaskPeer, call: RemoteCall, stream: acp.Stream): Promise<RemoteResult> {
  const output = new BoundedText(call.maxOutputBytes ?? 4_000_000);
  let outputError: AdapterError | undefined, sessionId: string | undefined;
  let active = false;
  const inTurn = (id: string) => active && id === sessionId && !outputError && !call.signal.aborted;
  const connection = acp.client({ name: 'everything-acp-peer' })
    .onRequest('session/request_permission', async ({ params }) => {
      const cancelled = {outcome:{outcome:'cancelled' as const}};
      if (!inTurn(params.sessionId)) return cancelled;
      const decision = await call.permission(params.toolCall, params.options);
      return inTurn(params.sessionId) ? decision : cancelled;
    })
    .onNotification('session/update', async ({ params }) => {
      if (!inTurn(params.sessionId)) return;
      if (params.update.sessionUpdate === 'agent_message_chunk' && params.update.content.type === 'text') {
        if (!output.append(params.update.content.text)) {
          outputError = new AdapterError('output_limit', 'Peer output exceeded its configured limit.');
          connection.close(outputError); return;
        }
      }
      await call.onUpdate?.(params.update);
    })
    .connect(stream);
  const cancel = () => {
    if (active && sessionId) void connection.agent.notify('session/cancel', { sessionId }).catch(() => {});
    connection.close(new Error('Peer call cancelled. Execution may have been interrupted.'));
  };
  call.signal.addEventListener('abort', cancel, { once: true });
  try {
    throwIfAborted(call.signal);
    const init = await connection.agent.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION,
      clientInfo: { name: 'everything-acp-peer', version: VERSION }, clientCapabilities: {} },
    { cancellationSignal: call.signal, stopWaitingOnCancel: true });
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) throw new AdapterError('peer_protocol', 'Peer selected an unsupported ACP version.');
    if (peer.expectAgent !== undefined) requireAgentName(init.agentInfo,peer.expectAgent);
    const handshake = handshakeEvidence(init);
    if (call.onReceipt && init.agentCapabilities?._meta?.[RECEIPT_KEY] !== 1) throw new AdapterError('peer_capability', 'Peer does not support task receipts. No prompt was sent.');
    if (call.resultMode && (init.agentCapabilities?._meta?.[LINK_CAPABILITY_KEY] as { passthrough?: boolean } | undefined)?.passthrough !== true) throw new AdapterError('peer_capability', 'Peer does not advertise exact peer-result delivery. No task was submitted.');
    const session = await connection.agent.request('session/new', { cwd: '/', mcpServers: [], ...(call.onReceipt ? { _meta: { [RECEIPT_KEY]: 1 } } : {}) },
      { cancellationSignal: call.signal, stopWaitingOnCancel: true });
    sessionId = session.sessionId;
    if (!sessionId) throw new AdapterError('peer_protocol','Peer returned an empty session ID. No prompt was sent.');
    if (call.onReceipt) {
      const id = receiptId.safeParse(session._meta?.[RECEIPT_KEY]);
      if (!id.success) throw new AdapterError('peer_receipt', 'Peer did not issue a valid receipt. No prompt was sent.');
      const ticket: TaskReceipt = { version: 1, id: id.data, endpointHash: endpointHash(peer.url) };
      // A pass-through or reverse proxy may relay ACP metadata without serving the status route.
      const reserved = await lookupTaskReceipt(peer, ticket, call.signal);
      if (reserved.state !== 'reserved' || reserved.received !== false || reserved.dispatched !== false)
        throw new AdapterError('peer_receipt', 'Peer could not confirm an unused receipt. No prompt was sent.');
      await abortable(call.onReceipt(ticket), call.signal);
      throwIfAborted(call.signal);
    }
    throwIfAborted(call.signal);
    active = true;
    let result: acp.PromptResponse;
    try {
      result = await connection.agent.request('session/prompt', { sessionId,
        prompt: [{ type: 'text', text: call.prompt }],
        ...(call.trace || call.resultMode ? { _meta: { ...(call.trace ? { [TRACE_KEY]: call.trace } : {}), ...(call.resultMode ? { [RESULT_MODE_KEY]: call.resultMode } : {}) } } : {}),
      }, { cancellationSignal: call.signal, stopWaitingOnCancel: true });
    } finally { active = false; }
    throwIfAborted(call.signal);
    if (outputError) throw outputError;
    if (result.stopReason === 'end_turn' && !/\S/.test(output.text)) throw new AdapterError('empty_output','Peer completed without non-empty text for this task.');
    return { text: output.text, stopReason: result.stopReason, agent:handshake.reportedAgent?.name ?? peer.id, peerId:peer.id, handshake };
  } catch (error) {
    throw outputError ?? error;
  } finally {
    call.signal.removeEventListener('abort', cancel);
    // Closing the transport releases the private remote session, including on errors.
    connection.close();
  }
}

export async function discoverPeer(peer: Pick<Peer, 'url' | 'tokenEnv'>, signal = AbortSignal.timeout(10_000)): Promise<unknown> {
  const endpoint = new URL(peer.url);
  endpoint.pathname = '/.well-known/eacp-agent.json'; endpoint.search = '';
  const response = await fetch(endpoint, { headers: peerHeaders(peer), signal, redirect: 'error' });
  return peerJson(response, 64_000, 'peer_discovery');
}

export async function lookupTaskReceipt(peer: Pick<Peer, 'url' | 'tokenEnv'>, receipt: TaskReceipt, signal = AbortSignal.timeout(10_000)): Promise<TaskReceiptStatus> {
  const ticket = receiptFile.parse(receipt);
  if (endpointHash(peer.url) !== ticket.endpointHash) throw new AdapterError('peer_receipt', 'This receipt belongs to another peer address.');
  // Only the caller supplies the destination and credential. The file never selects either.
  const endpoint = new URL(peer.url);
  endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/receipts/' + ticket.id;
  const response = await fetch(endpoint, { method: 'GET', headers: peerHeaders(peer), signal, redirect: 'error' });
  const status = receiptStatus.parse(await peerJson(response, 2048, 'peer_receipt'));
  if (status.id !== ticket.id) throw new AdapterError('peer_receipt', 'Peer returned a status for a different receipt.');
  return status;
}

async function peerJson(response: Response, limit: number, kind: string): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new AdapterError(kind, `Peer lookup returned HTTP ${response.status}.`);
  }
  if (!response.body) throw new AdapterError(kind, 'Peer returned an empty response.');
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new AdapterError('output_limit', 'Peer lookup response exceeded its size limit.');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function connectRemoteStdio(peer: Pick<Peer, 'url' | 'tokenEnv'>): Promise<void> {
  let outer: acp.AgentConnection;
  const inner = acp.client({ name: 'everything-acp-network-bridge' })
    .onRequest('*', ({ method, params, signal }) => outer.client.request(method, params, { cancellationSignal: signal, stopWaitingOnCancel: true }))
    .onNotification('*', ({ method, params }) => outer.client.notify(method, params))
    .connect(remoteStream(peer));
  outer = acp.agent({ name: 'everything-acp-network-bridge' })
    .onRequest('*', ({ method, params, signal }) => inner.agent.request(method, params, { cancellationSignal: signal, stopWaitingOnCancel: true }))
    .onNotification('*', ({ method, params }) => inner.agent.notify(method, params))
    .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  const close = () => { outer.close(); inner.close(); };
  process.once('SIGTERM', close); process.once('SIGINT', close);
  try { await Promise.race([outer.closed, inner.closed]); }
  finally { close(); process.off('SIGTERM', close); process.off('SIGINT', close); }
}
