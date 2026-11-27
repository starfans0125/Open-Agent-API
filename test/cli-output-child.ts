import { fork } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function startOutputCli(args: string[], dir: string, target: string, fault = '') {
  const child = fork(path.resolve('dist/src/cli.js'), args, {
    execArgv: fault
      ? ['--import', pathToFileURL(path.resolve('test/fixtures/cli-output-fault.mjs')).href]
      : [],
    env: {
      ...process.env,
      OAA_TEST_OUTPUT_DIR: dir,
      OAA_TEST_OUTPUT_OUT: target,
      OAA_TEST_OUTPUT_FAULT: fault,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    timeout: 60_000,
  });
  let stdout = '',
    stderr = '';
  child.stdout!.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr!.on('data', (chunk) => {
    stderr += chunk;
  });
  const ended = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  return { proc: child, ended };
}
