import { createServer, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AcpServer } from '@agentclientprotocol/sdk/experimental/server';
import { createNodeHttpHandler } from '@agentclientprotocol/sdk/experimental/node';
import type { Manifest } from '../manifest.js';
import { createWrappingAgent } from '../server.js';
import { createProxyConnector } from '../proxy.js';
import { TaskReceiptBook, receiptId, RETENTION_SECONDS, type ReceiptJournal } from './receipts.js';
import { openReceiptStore } from './receipt-store.js';

export interface HostOptions {
  token: string;
  workspaceRoot: string;
  host?: string;
  port?: number;
  allowRemote?: boolean;
  publicOrigin?: string;
  receiptStore?: string;
}
export interface HostedAgent { url: string; server: Server; close(): Promise<void> }

function authorized(value: string | undefined, token: string): boolean {
  if (!value?.startsWith('Bearer ')) return false;
  const provided = Buffer.from(value.slice(7)), expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export async function hostAgent(config: Manifest, options: HostOptions): Promise<HostedAgent> {
  if (options.token.length < 24 || /\s/.test(options.token)) throw new Error('Node access tokens must have at least 24 non-whitespace characters.');
  const host = options.host ?? '127.0.0.1';
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host);
  if (!loopback && !options.allowRemote) throw new Error('Non-loopback hosting requires explicit allowRemote authorization.');
  const root = await realpath(resolve(options.workspaceRoot));
  if (!await stat(root).then(info => info.isDirectory())) throw new Error('Node workspace root must be a directory.');
  if (options.publicOrigin && (new URL(options.publicOrigin).username || new URL(options.publicOrigin).password)) throw new Error('Public origin may not contain credentials.');
  const publicOrigin = options.publicOrigin ? new URL(options.publicOrigin).origin : undefined;
  if (publicOrigin && !['http:', 'https:'].includes(new URL(publicOrigin).protocol)) throw new Error('Public origin must use HTTP(S).');
  const cleanups = new Set<Promise<void>>();
  if (options.receiptStore !== undefined && config.type === 'acp') throw new Error('Native ACP pass-through does not own task receipts.');
  let receipts = config.type === 'acp' ? undefined : new TaskReceiptBook();
  let journal: ReceiptJournal | undefined;
  let shuttingDown = false;
  const transport = new AcpServer({
    createAgent: () => config.type === 'acp' ? createProxyConnector(config, { workspaceRoot: root }) : createWrappingAgent(config, { workspaceRoot: root,
      ...(receipts ? { receipts } : {}),
      onCleanup: cleanup => { cleanups.add(cleanup); void cleanup.finally(() => cleanups.delete(cleanup)); },
    }),
    maxBufferedBytes: Math.max(config.maxOutputBytes * 2, 1_048_576), maxBufferedSessionStreams: 32, maxOutputStallMs: 30_000,
  });
  const handle = createNodeHttpHandler(transport, { maxRequestBodyBytes: Math.min(config.maxHistoryBytes + 64_000, 16_000_000) });
  const server = createServer((req, res) => {
    const deny = (code: number, message: string) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ error: message })); req.resume(); };
    if (shuttingDown) { deny(503, 'Node is shutting down.'); return; }
    let requestUrl: URL;
    try { requestUrl = new URL(req.url ?? '/', 'http://localhost'); } catch { deny(400, 'Invalid request target.'); return; }
    const origin = req.headers.origin;
    if (origin && origin !== publicOrigin) { deny(403, 'Cross-origin access is disabled.'); return; }
    if (loopback) {
      let hostname: string;
      try { hostname = new URL(`http://${req.headers.host}`).hostname; } catch { deny(400, 'Invalid Host header.'); return; }
      if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) && (!publicOrigin || req.headers.host !== new URL(publicOrigin).host)) { deny(403, 'Host is not allowed.'); return; }
    }
    if (!authorized(req.headers.authorization, options.token)) { deny(401, 'Node authentication required.'); return; }
    if (receipts && requestUrl.pathname.startsWith('/acp/receipts/')) {
      if (req.method !== 'GET') { deny(405, 'Receipt status is read-only.'); return; }
      const id = receiptId.safeParse(requestUrl.pathname.slice('/acp/receipts/'.length));
      if (!id.success) { deny(400, 'Invalid receipt ID.'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(receipts.lookup(id.data))); return;
    }
    if (requestUrl.pathname === '/.well-known/eacp-agent.json' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ schemaVersion: 1, id: config.id, name: config.name, description: config.description,
        adapter: config.type, status: config.status, protocol: 'acp-v1',
        transports: [{ type: 'streamable-http', path: '/acp', experimental: true }],
        ...(receipts ? { taskReceipts: { version: 1, retentionSeconds: RETENTION_SECONDS, ...(journal ? { restartRecovery: true } : {}) } } : {}),
        peers: config.links?.peers.map(peer => ({ id: peer.id, description: peer.description })) ?? [],
      })); return;
    }
    if (requestUrl.pathname !== '/acp') { deny(404, 'Unknown endpoint.'); return; }
    handle(req, res);
  });
  server.headersTimeout = 10_000; server.requestTimeout = 30_000; server.maxConnections = 128;
  let url: string;
  try {
    if (options.receiptStore !== undefined) {
      journal = await openReceiptStore(options.receiptStore, config.id, config.type, root);
      receipts = new TaskReceiptBook(journal);
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? 0, host, () => { server.off('error', reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Failed to obtain the node address.');
    url = `${publicOrigin ?? `http://${host.includes(':') ? `[${host}]` : host}:${address.port}`}/acp`;
  } catch (error) {
    if (server.listening) server.close();
    journal?.close(); throw error;
  }
  let closing: Promise<void> | undefined;
  return { url, server, close: () => closing ??= (async () => {
    shuttingDown = true;
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    try {
      await transport.close();
      await Promise.allSettled([...cleanups]);
    } finally {
      try { server.closeAllConnections(); await closed; } finally { journal?.close(); }
    }
  })() };
}
