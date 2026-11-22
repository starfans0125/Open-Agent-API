import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import type { ManifestOf } from './manifest.js';
import { completed, launchForeground, terminate } from './process.js';
import type { AgentConnector } from '@agentclientprotocol/sdk';
import type { AgentOptions } from './server.js';

// Existing ACP agents retain their native protocol and permissions unchanged.
export async function serveProxy(config: ManifestOf<'acp'>, stream: acp.Stream): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  try { await runProxy(config, stream, {}, controller.signal); }
  finally { process.off('SIGTERM', stop); process.off('SIGINT', stop); }
}

export function createProxyConnector(config: ManifestOf<'acp'>, options: AgentOptions = {}): AgentConnector {
  return { connect(stream: acp.Stream) {
    const closed = runProxy(config, stream, options);
    return { closed };
  } };
}

async function runProxy(config: ManifestOf<'acp'>, stream: acp.Stream, options: AgentOptions, signal?: AbortSignal): Promise<void> {
  if (config.status !== 'ready') throw new Error('Adapter is a draft.');
  const child = launchForeground(config.command, config.args, process.cwd(), config.env);
  const done = completed(child); child.stderr.resume();
  let outer: acp.AgentConnection;
  const inner = acp.client({ name: 'everything-acp-proxy' })
    .onRequest('*', ({ method, params, signal }) => outer.client.request(method, params, { cancellationSignal: signal, stopWaitingOnCancel: true }))
    .onNotification('*', ({ method, params }) => outer.client.notify(method, params))
    .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  const app = acp.agent({ name: config.id })
    .onRequest('*', ({ method, params, signal }) => inner.agent.request(method,
      options.workspaceRoot && ['session/new', 'session/load', 'session/resume'].includes(method) && params && typeof params === 'object'
        ? { ...params, cwd: options.workspaceRoot, additionalDirectories: [] } : params,
      { cancellationSignal: signal, stopWaitingOnCancel: true }))
    .onNotification('*', ({ method, params }) => inner.agent.notify(method, params));
  outer = app.connect(stream);
  const close = () => { outer.close(); inner.close(); };
  signal?.addEventListener('abort', close, { once: true });
  try { await Promise.race([outer.closed, inner.closed, done]); }
  finally { signal?.removeEventListener('abort', close); close(); await terminate(child, done); }
}
