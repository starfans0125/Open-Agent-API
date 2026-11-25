/**
 * Windows has no POSIX mode bits: `0o600` on a key file is ignored and the file inherits the
 * directory ACL. This best-effort helper removes inherited entries and grants only the current
 * user full control (`icacls <file> /inheritance:r /grant:r <user>:F`). Failure is silent: the
 * file stays protected only by its parent directory, as documented in docs/windows.md.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

// Only used when adopting an existing credential. Mode bits on Windows cannot establish ownership.
export async function ownerControlsOrphanKey(file: string, dir: string): Promise<boolean> {
  const system = process.env.SystemRoot;
  if (!system || !path.isAbsolute(system)) return false;
  const ps = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.SecurityIdentifier]
    $self = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($self, 'S-1-5-18', 'S-1-5-32-544')
    foreach ($target in @($env:OAA_INIT_DIR, $env:OAA_INIT_KEY)) {
      $acl = Get-Acl -LiteralPath $target
      if ($trusted -notcontains $acl.GetOwner($sid).Value) { exit 1 }
      $rules = $acl.GetAccessRules($true, $true, $sid)
      if (!$rules.Count) { exit 1 }
      foreach ($ace in $rules) {
        if ($ace.AccessControlType -ne 'Allow' -or ($ace.PropagationFlags -band 2) -or
            $trusted -contains $ace.IdentityReference.Value) { continue }
        # Generic write/all, plus create, remove, change attributes, ACL or owner.
        if ($target -eq $env:OAA_INIT_KEY -or ([int64]$ace.FileSystemRights -band 0x500D0156)) { exit 1 }
      }
    }
    exit 0`;
  return new Promise((resolve) => {
    execFile(
      ps,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      {
        env: { ...process.env, OAA_INIT_DIR: dir, OAA_INIT_KEY: file },
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 4096,
      },
      (error) => resolve(!error),
    );
  });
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
  if (!user) return false;
  return await new Promise<boolean>((resolve) => {
    try {
      execFile('icacls', icaclsArgs(file, user), { windowsHide: true, timeout: 5000 }, (error) =>
        resolve(!error),
      );
    } catch {
      resolve(false);
    }
  });
}
