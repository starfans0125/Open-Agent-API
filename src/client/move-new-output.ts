import { execFile } from 'node:child_process';
import path from 'node:path';
import { getSystemErrorName, promisify } from 'node:util';
import { runWindowsProfileScript } from '../core/win-acl.js';

const exec = promisify(execFile);
const ioError = (code: string) =>
  Object.assign(new Error('Exclusive file move: ' + code), { code });
const darwinMove = `
ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
ObjC.bindFunction("__error", ["int *", []]);
function run(a) {
  var err = $.__error();
  return $.renamex_np(a[0], a[1], 4 /* RENAME_EXCL */) === 0 ? 0 : err[0];
}`;
const linuxMove = `
import errno, os, sys
try:
    import ctypes
    move = ctypes.CDLL(None, use_errno=True).renameat2
except (ImportError, AttributeError):
    print(errno.ENOSYS)
else:
    src, dst = map(os.fsencode, sys.argv[1:])
    # AT_FDCWD, RENAME_NOREPLACE. Both paths are absolute and on the same volume.
    print(0 if move(-100, src, -100, dst, 1) == 0 else ctypes.get_errno())
`;
const windowsMove = `
$ErrorActionPreference='Stop'
try { [System.IO.File]::Move($env:OAA_DOWNLOAD_STAGE, $env:OAA_DOWNLOAD_TARGET); 'ok' }
catch {
  switch ($_.Exception.GetBaseException().HResult -band 65535) {
    { $_ -in 80,183 } { 'exists'; break }
    { $_ -in 1,50,120 } { 'unsupported'; break }
    default { throw }
  }
}`;

/** Node's rename replaces an existing file. Use a native no-replace operation, never
 * an existence check followed by rename, even when the volume cannot make hard links. */
export async function moveNewOutput(stage: string, target: string): Promise<void> {
  if (process.platform === 'win32') {
    if (!process.env.SystemRoot || !path.isAbsolute(process.env.SystemRoot))
      throw ioError('ENOSYS');
    let result: string;
    try {
      result = await runWindowsProfileScript(windowsMove, {
        OAA_DOWNLOAD_STAGE: stage,
        OAA_DOWNLOAD_TARGET: target,
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw ioError('ENOSYS');
      throw e;
    }
    if (result === 'ok') return;
    throw ioError(result === 'exists' ? 'EEXIST' : result === 'unsupported' ? 'ENOTSUP' : 'EIO');
  }
  const opts = { env: { LC_ALL: 'C' }, timeout: 10_000, maxBuffer: 8192 };
  let stdout: string;
  try {
    if (process.platform === 'darwin') {
      ({ stdout } = await exec(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', darwinMove, stage, target],
        opts,
      ));
    } else if (process.platform === 'linux') {
      ({ stdout } = await exec(
        '/usr/bin/python3',
        ['-I', '-S', '-c', linuxMove, stage, target],
        opts,
      ));
    } else throw ioError('ENOTSUP');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw ioError(code === 'ENOENT' ? 'ENOSYS' : typeof code === 'string' ? code : 'EIO');
  }
  const reply = stdout.trim();
  if (reply === '0') return;
  throw ioError(/^[1-9][0-9]{0,3}$/.test(reply) ? getSystemErrorName(-Number(reply)) : 'EIO');
}
