import { STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { LIMITS } from '../core/limits.js';
import { NODE_HANDSHAKE_MS } from './node-messages.js';

export const MAX_PENDING_NODE_HANDSHAKES = 64;

export function rejectNodeUpgrade(socket: Duplex, status: 401 | 403 | 503): void {
  // ws has not taken ownership of this raw socket; the peer can disappear during the reply.
  socket.on('error', () => socket.destroy());
  socket.once('finish', () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

/** Bound unfinished handshakes independently of the number of registered workers. */
export class NodeConnections {
  private readonly peers = new Map<string, Set<WebSocket>>();
  private readonly pending = new Set<string>();
  private readonly server = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: LIMITS.nodeMessageBytes,
  });

  upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    nodeId: string,
    accept: (peer: WebSocket, hello: string) => void,
  ): void {
    if (this.pending.has(nodeId) || this.pending.size >= MAX_PENDING_NODE_HANDSHAKES) {
      rejectNodeUpgrade(socket, 503);
      return;
    }
    // Without an asynchronous verifier, ws validates the upgrade and claims its slot in this turn.
    this.server.handleUpgrade(req, socket, head, (peer) => {
      let group = this.peers.get(nodeId);
      if (!group) this.peers.set(nodeId, (group = new Set()));
      group.add(peer);
      this.pending.add(nodeId);

      const expiresAt = performance.now() + NODE_HANDSHAKE_MS;
      const timeout = setTimeout(() => peer.terminate(), NODE_HANDSHAKE_MS).unref();
      let waiting = true;
      const release = () => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timeout);
        this.pending.delete(nodeId);
      };
      peer.once('close', () => {
        release();
        group.delete(peer);
        if (!group.size) this.peers.delete(nodeId);
      });
      peer.on('error', () => {});
      peer.once('message', (bytes) => {
        if (peer.readyState !== WebSocket.OPEN || performance.now() >= expiresAt) {
          peer.terminate();
          return;
        }
        try {
          accept(peer, bytes.toString());
          release();
        } catch {
          // A peer can ignore a close frame. Keep its slot and deadline until it actually closes.
          peer.close(1008, 'Invalid or duplicate node');
        }
      });
    });
  }

  disconnect(nodeId: string): void {
    for (const peer of this.peers.get(nodeId) ?? []) peer.terminate();
  }

  close(): void {
    for (const nodeId of this.peers.keys()) this.disconnect(nodeId);
    this.server.close();
  }
}
