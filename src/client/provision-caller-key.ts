import { lstat, mkdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { privateProfileFileIssue, publishPrivateIfAbsent } from '../config/initial-files.js';
import { replaceProfileConfig, withProfileWriter } from '../config/profile-update.js';
import { bi } from '../core/locale.js';
import { Fault, sha } from '../core/util.js';
import { restrictToOwner } from '../core/win-acl.js';
import { GatewayClient } from './client.js';
import {
  callerKeyUnverified,
  checkCallerGrant,
  observeCallerKey,
  readCallerKey,
  type CallerKeyState,
} from './caller-key.js';
import { callerScopes, issueCallerCredential } from './onboarding.js';

const recover = () =>
  new Fault(
    'caller_key_recovery_required',
    bi(
      '调用密钥尚未安全就位。请保留原文件，在管理控制台核对已签发的密钥后再处理待恢复目录。不会自动重复签发。',
      'The caller key could not be safely installed. Keep the original file and review issued keys in the console before handling the pending directory. Issuance is not automatically replayed.',
    ),
    409,
  );
// Custom configured tokens can work, but a rejection alone does not make them ours to replace.
const issuedFormat = (value: string) =>
  /^(?:sk-oaa-[A-Za-z0-9]{48}|oaa_[A-Za-z0-9_-]{43})$/.test(value);
function usable(state: CallerKeyState): boolean {
  if (state.kind === 'not-granted')
    throw new Fault(
      'scope_denied',
      bi(
        '这把调用密钥无权访问所选智能体；不会扩大它的权限。',
        'The caller key does not grant the selected agent. Its permissions will not be widened.',
      ),
      403,
    );
  return state.kind === 'usable';
}

// On an ambiguous POST the gateway cannot return the secret a second time. A directory reserved
// before issuance distinguishes an unfinished attempt from a genuinely new setup after a restart.
export async function ensureQuickstartKey(
  admin: GatewayClient,
  dir: string,
  agent: string,
): Promise<{ file: string; reused: boolean }> {
  return provisionCallerKey(admin, path.join(dir, 'quickstart.key'), agent, {
    name: 'quickstart',
    grant: '*',
    replaceRejected: true,
  });
}

export async function provisionCallerKey(
  admin: GatewayClient,
  file: string,
  agent: string,
  options: { name: string; grant: string; replaceRejected: boolean },
): Promise<{ file: string; reused: boolean }> {
  const dir = path.dirname(file);
  if (usable(await observeCallerKey(admin.url, file, agent))) return { file, reused: true };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const root = await lstat(dir),
    uid = process.getuid?.();
  if (!root.isDirectory() || (uid !== undefined && (root.uid !== uid || root.mode & 0o022)))
    throw recover();
  return withProfileWriter(
    dir,
    async () => {
      const current = await observeCallerKey(admin.url, file, agent);
      if (usable(current)) return { file, reused: true };
      if (
        current.kind !== 'missing' &&
        (!options.replaceRejected ||
          current.kind !== 'rejected' ||
          !current.direct ||
          !issuedFormat(current.text.trim()) ||
          (await privateProfileFileIssue(file)))
      )
        throw recover();
      const previous = current.kind === 'missing' ? null : current.text;
      const pending = path.join(
        dir,
        '.oaa-' +
          path.basename(file, '.key') +
          '-' +
          (previous === null ? 'new' : sha(previous)) +
          '.pending',
      );
      const candidate = path.join(pending, 'issued.key');
      let fresh = true;
      try {
        await mkdir(pending, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        fresh = false;
      }
      const s = await lstat(pending);
      if (!s.isDirectory() || (uid !== undefined && (s.uid !== uid || s.mode & 0o077)))
        throw recover();
      let issuedId: string | undefined;
      if (fresh) {
        if (process.platform === 'win32' && !(await restrictToOwner(pending))) throw recover();
        const issued = await issueCallerCredential(
          admin,
          options.name,
          [options.grant],
          true,
        ).catch(() => {
          throw recover();
        });
        if (
          typeof issued?.id !== 'string' ||
          !issued.id ||
          typeof issued.token !== 'string' ||
          !issuedFormat(issued.token)
        )
          throw recover();
        issuedId = issued.id;
        if (!(await publishPrivateIfAbsent(candidate, Buffer.from(issued.token + '\n'))))
          throw recover();
      }
      const staged = await readCallerKey(candidate);
      if (!staged?.direct || (await privateProfileFileIssue(candidate))) throw recover();
      // A readable catalog alone cannot prove a recovered credential is a caller rather than an admin.
      let principal, expectedOwner: unknown;
      const client = new GatewayClient(admin.url, staged.text.trim());
      try {
        ({ principal } = await client.request<{
          principal?: {
            id?: unknown;
            owner?: unknown;
            name?: unknown;
            scopes?: unknown;
            agents?: unknown;
          };
        }>('GET', '/v1/me', undefined, { timeoutMs: 5000 }));
        if (!fresh)
          expectedOwner = (
            await admin.request<{ principal?: { owner?: string } }>('GET', '/v1/me', undefined, {
              timeoutMs: 5000,
            })
          ).principal?.owner;
      } catch (e) {
        if (e instanceof Fault && e.status === 401) throw recover();
        throw callerKeyUnverified();
      }
      const scopes = callerScopes(true);
      if (
        !principal ||
        typeof principal.id !== 'string' ||
        !principal.id ||
        (fresh
          ? principal.id !== issuedId
          : typeof expectedOwner !== 'string' ||
            !expectedOwner ||
            principal.owner !== expectedOwner) ||
        principal.name !== options.name ||
        !Array.isArray(principal.agents) ||
        principal.agents.length !== 1 ||
        principal.agents[0] !== options.grant ||
        !Array.isArray(principal.scopes) ||
        principal.scopes.length !== scopes.length ||
        !scopes.every((scope) => (principal.scopes as unknown[]).includes(scope))
      )
        throw recover();
      if ((await checkCallerGrant(client, agent)) !== 'usable') throw recover();
      if (previous === null) {
        if (!(await publishPrivateIfAbsent(file, Buffer.from(staged.text)))) throw recover();
      } else {
        await replaceProfileConfig(file, previous, staged.text);
      }
      // Do not delete unknown siblings or let failure to clean up undo a confirmed publication.
      try {
        await unlink(candidate);
        await rmdir(pending);
      } catch {
        process.emitWarning('The private caller-key staging directory could not be cleaned.', {
          code: 'OAA_CALLER_KEY_CLEANUP',
        });
      }
      return { file, reused: false };
    },
    'caller-key',
  );
}
