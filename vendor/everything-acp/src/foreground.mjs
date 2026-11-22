// A detached POSIX group leader stays alive while a descendant owns an output pipe.
// The parent can signal that group without reusing a PID after its leader has exited.
import { spawn } from 'node:child_process';

if (!process.send || process.platform === 'win32') throw new Error('Internal POSIX foreground helper requires IPC.');
let started = false, stopping = false, finished = false, escalation;
const onTerm = () => {
  stopping = true;
  if (!started && process.connected) process.disconnect();
};
const ownerGone = () => {
  if (finished || escalation) return;
  escalation = setTimeout(() => process.kill(-process.pid, 'SIGKILL'), 1500);
  if (!stopping) { stopping = true; process.kill(-process.pid, 'SIGTERM'); }
};
process.on('SIGTERM', onTerm);
process.once('disconnect', ownerGone);
process.stdout.on('error', ownerGone);
process.stderr.on('error', ownerGone);
process.once('message', ({ command, args, env }) => {
  if (stopping) return;
  started = true;
  const target = spawn(command, args, { env, stdio: ['inherit', 'pipe', 'pipe'], shell: false });
  target.stdout.pipe(process.stdout, { end: false });
  target.stderr.pipe(process.stderr, { end: false });
  let launchError;
  target.once('error', error => { launchError = error.code === 'ENOENT' ? 127 : 126; });
  target.once('close', (code, signal) => {
    finished = true;
    clearTimeout(escalation);
    // A cancelled worker may close both pipes without exiting. Retire any
    // remaining members before releasing the group leader's identity.
    if (stopping) { process.kill(-process.pid, 'SIGKILL'); return; }
    process.off('disconnect', ownerGone);
    process.off('SIGTERM', onTerm);
    // Node ignores some signals (including SIGPIPE). Report the native exit
    // instead of re-raising it and accidentally turning partial output into success.
    process.exitCode = launchError ?? code ?? 1;
    const disconnect = () => { if (process.connected) process.disconnect(); };
    if (signal && process.connected) process.send('target-signalled', disconnect);
    else disconnect();
  });
});
