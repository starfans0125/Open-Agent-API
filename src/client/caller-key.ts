import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { bi } from '../core/locale.js';
import { Fault } from '../core/util.js';
import { GatewayClient } from './client.js';

export const callerKeyUnverified = () =>
  new Fault(
    'caller_key_unverified',
    bi(
      '未能确认已有调用密钥的状态。未因此补发密钥；请检查网关和密钥文件后重试。',
      'The existing caller key could not be verified. This is not a reason to issue another key; check the gateway and key file, then retry.',
    ),
    503,
  );

type ReadKey = { text: string; direct: boolean };
export async function readCallerKey(file: string): Promise<ReadKey | undefined> {
  let entry;
  try {
    entry = await lstat(file, { bigint: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw callerKeyUnverified();
  }
  let handle;
  try {
    // An intentional link may still be used read-only, but never as a rotation destination.
    const target = entry.isSymbolicLink() ? await realpath(file) : file;
    const named = entry.isSymbolicLink() ? await lstat(target, { bigint: true }) : entry;
    if (!named.isFile() || named.size < 1n || named.size > 4096n) throw callerKeyUnverified();
    handle = await open(
      target,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile() ||
      named.ino !== before.ino ||
      named.dev !== before.dev ||
      named.size !== before.size ||
      named.ctimeNs !== before.ctimeNs
    )
      throw callerKeyUnverified();
    const buf = Buffer.alloc(Number(before.size));
    for (let n = 0; n < buf.length;) {
      const { bytesRead } = await handle.read(buf, n, buf.length - n, n);
      if (!bytesRead) throw callerKeyUnverified();
      n += bytesRead;
    }
    const after = await lstat(target, { bigint: true });
    if (
      !after.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.ctimeNs !== after.ctimeNs ||
      before.size !== after.size
    )
      throw callerKeyUnverified();
    const text = buf.toString('utf8');
    if (!/^[\x21-\x7e]{1,990}$/.test(text.trim()) || !Buffer.from(text).equals(buf))
      throw callerKeyUnverified();
    return { text, direct: !entry.isSymbolicLink() && before.nlink === 1n };
  } catch {
    throw callerKeyUnverified();
  } finally {
    await handle?.close();
  }
}

export type CallerKeyState =
  { kind: 'missing' } | ({ kind: 'usable' | 'not-granted' | 'rejected' } & ReadKey);
export async function observeCallerKey(
  url: string,
  file: string,
  agentId: string,
): Promise<CallerKeyState> {
  const key = await readCallerKey(file);
  if (!key) return { kind: 'missing' };
  return { kind: await checkCallerGrant(new GatewayClient(url, key.text.trim()), agentId), ...key };
}

export async function checkCallerGrant(
  client: GatewayClient,
  agentId: string,
): Promise<'usable' | 'not-granted' | 'rejected'> {
  const request = { signal: AbortSignal.timeout(5000) };
  try {
    try {
      const detail = await client.request<{ object?: unknown; id?: unknown }>(
        'GET',
        '/v1/models/' + encodeURIComponent(agentId),
        undefined,
        request,
      );
      if (detail?.object !== 'model' || detail.id !== agentId) throw callerKeyUnverified();
      return 'usable';
    } catch (error) {
      if (error instanceof Fault && error.status === 404 && error.code === 'agent_not_found')
        return 'not-granted';
      // Older gateways can implement the collection but not its detail route. A bare 404 alone
      // is not proof the key was rejected; only the legacy catalog may answer this fallback.
      if (!(error instanceof Fault) || ![404, 405, 501].includes(error.status)) throw error;
    }
    const body = await client.request<{
      object?: unknown;
      data?: unknown;
    }>('GET', '/v1/models', undefined, request);
    if (
      body?.object !== 'list' ||
      !Array.isArray(body.data) ||
      !body.data.every((m) => m && typeof m.id === 'string')
    )
      throw callerKeyUnverified();
    return body.data.some((m) => m.id === agentId) ? 'usable' : 'not-granted';
  } catch (e) {
    if (e instanceof Fault) {
      if (e.status === 401 && ['unauthorized', 'key_expired'].includes(e.code)) return 'rejected';
      if (e.status === 403 && e.code === 'scope_denied') return 'not-granted';
    }
    throw callerKeyUnverified();
  }
}
