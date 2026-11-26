/**
 * Windows has no POSIX mode bits: `0o600` on a key file is ignored and the file inherits the
 * directory ACL. This best-effort helper removes inherited entries and grants only the current
 * user full control (`icacls <file> /inheritance:r /grant:r <user>:F`). Failure is silent: the
 * file stays protected only by its parent directory, as documented in docs/windows.md.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/** Pass fixed application code intact to Windows PowerShell; paths remain ordinary environment values. */
export async function runWindowsProfileScript(
  command: string,
  extraEnv: NodeJS.ProcessEnv,
): Promise<string> {
  const system = process.env.SystemRoot;
  if (!system || !path.isAbsolute(system)) throw new Error('Windows system directory unavailable.');
  const ps = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = { ...process.env, ...extraEnv };
  // A parent pwsh or developer shell may advertise modules for a different .NET runtime.
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = path.join(path.dirname(ps), 'Modules');
  return new Promise((resolve, reject) => {
    const child = execFile(
      ps,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(command, 'utf16le').toString('base64'),
      ],
      {
        env,
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 128 * 1024,
      },
      (error, stdout) =>
        error
          ? reject(
              Object.assign(new Error('Windows profile operation failed.'), { code: error.code }),
            )
          : resolve(stdout.trim()),
    );
    child.stdin?.end();
  });
}

type Ace = { who: string; kind: number; flags: number; rights: number };
type Descriptor = { owner: string; rules: Ace[] };
export function classifyWindowsProfileAcl(value: { user: string; items: Descriptor[] }): string {
  const sid = (s: unknown) => typeof s === 'string' && /^S-1-(?:\d+-)+\d+$/.test(s);
  if (!sid(value?.user) || !Array.isArray(value.items) || value.items.length !== 2)
    return 'unreadable';
  const trusted = new Set([value.user, 'S-1-5-18', 'S-1-5-32-544']);
  for (const [index, item] of value.items.entries()) {
    if (!item || !trusted.has(item.owner)) return index === 0 ? 'directory-owner' : 'key-owner';
    if (!Array.isArray(item.rules) || !item.rules.length) return 'empty-acl';
    for (const ace of item.rules) {
      if (
        !ace ||
        !sid(ace.who) ||
        ![0, 1].includes(ace.kind) ||
        !Number.isInteger(ace.flags) ||
        !Number.isInteger(ace.rights)
      )
        return 'unreadable';
      if (ace.kind === 1 || (ace.flags & 2) !== 0 || trusted.has(ace.who)) continue;
      if (index === 1) return 'shared-key';
      // Generic write/all, plus create, remove, change attributes, ACL or owner.
      if ((ace.rights & 0x500d0156) !== 0) return 'shared-directory';
    }
  }
  return 'private';
}

// Return only a classification; do not print SIDs, paths or ACL text in a diagnostic.
async function readProfilePrivacy(file: string, dir: string): Promise<string> {
  const script = `
    $ErrorActionPreference = 'Stop'
    $phase = 'identity'
    try {
      $sid = [System.Security.Principal.SecurityIdentifier]
      $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $sections = [System.Security.AccessControl.AccessControlSections]'Owner, Access'
      $list = @(foreach ($target in @($env:OAA_INIT_DIR, $env:OAA_INIT_KEY)) {
        if ($target -eq $env:OAA_INIT_DIR) {
          $phase = 'directory-descriptor'
          $acl = [System.IO.Directory]::GetAccessControl($target,$sections)
        } else {
          $phase = 'key-descriptor'
          $acl = [System.IO.File]::GetAccessControl($target,$sections)
        }
        $phase = 'access-rules'
        $rules = @(foreach ($ace in $acl.GetAccessRules($true, $true, $sid)) {
          @{ who=$ace.IdentityReference.Value; kind=[int]$ace.AccessControlType; flags=[int]$ace.PropagationFlags; rights=[long]$ace.FileSystemRights }
        })
        @{ owner=($acl.GetOwner($sid)).Value; rules=$rules }
      })
      $phase = 'serialize'
      $result = @{ user=$user; items=$list }
      [Console]::Out.Write((ConvertTo-Json -InputObject $result -Compress -Depth 6))
    } catch { [Console]::Out.Write(('{"failure":"' + $phase + ':' + $_.Exception.GetBaseException().GetType().Name + '"}')) }`;
  try {
    const value = JSON.parse(
      await runWindowsProfileScript(script, { OAA_INIT_DIR: dir, OAA_INIT_KEY: file }),
    );
    if (
      typeof value?.failure === 'string' &&
      /^(identity|directory-descriptor|key-descriptor|access-rules|serialize):[A-Za-z]{1,64}Exception$/.test(
        value.failure,
      )
    )
      return value.failure;
    return classifyWindowsProfileAcl(value);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return typeof code === 'number' ? `acl-query-exit-${code}` : 'acl-query-unavailable';
  }
}

/** A missing helper response is not an ACL decision. Only repeat the read, never the credential operation. */
export async function orphanKeyPrivacy(
  file: string,
  dir: string,
  observe = readProfilePrivacy,
): Promise<string> {
  const first = await observe(file, dir);
  return first === 'acl-query-unavailable' || first.startsWith('acl-query-exit-')
    ? observe(file, dir)
    : first;
}

/** Only for new, empty staging paths. A lost utility acknowledgement does not undo an applied DACL. */
export async function protectWindowsStage(
  file: string,
  dir: string,
  set = restrictToOwner,
  observe = readProfilePrivacy,
): Promise<string> {
  let state = 'unverified';
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await set(file)) return 'private';
    state = await observe(file, dir);
    if (state === 'private') return state;
  }
  return state;
}
/** The `icacls` argument list that limits `file` to `user`; exported for tests. */
export function icaclsArgs(file: string, user: string): string[] {
  return [file, '/inheritance:r', '/grant:r', `${user}:F`, '/q'];
}

function currentUser(): string | undefined {
  const name = process.env.USERNAME ?? os.userInfo().username;
  if (!name) return undefined;
  const domain = process.env.USERDOMAIN;
  return domain ? `${domain}\\${name}` : name;
}

export async function restrictToOwner(
  file: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== 'win32') return false;
  const user = currentUser();
  const system = process.env.SystemRoot;
  if (!user || !system || !path.isAbsolute(system)) return false;
  // Discovery may deliberately set PATH to only the installed agents. Never resolve an ACL tool there.
  const utility = path.join(system, 'System32', 'icacls.exe');
  return await new Promise<boolean>((resolve) => {
    try {
      execFile(utility, icaclsArgs(file, user), { windowsHide: true, timeout: 5000 }, (error) =>
        resolve(!error),
      );
    } catch {
      resolve(false);
    }
  });
}
