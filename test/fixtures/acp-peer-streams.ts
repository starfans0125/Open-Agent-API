import { ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { AcpPeer } from '../../src/engines/acp.js';

/** Exercise the real peer with exact read boundaries and no subprocess scheduling. */
export function receiver(
  notification: (method: string, params: Record<string, unknown>) => void,
  Peer = AcpPeer,
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdio: ChildProcessWithoutNullStreams['stdio'] = [stdin, stdout, stderr, null, null];
  const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio });
  const peer = new Peer(child, { request: async () => null, notification });
  return { stdout, peer };
}
