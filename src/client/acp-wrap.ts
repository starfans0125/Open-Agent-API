import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { Fault, writePrivate } from '../core/util.js';
import { nativeEnvironment, ownedProcess } from '../engines/process.js';
import { bundledAcpCli } from '../config/acp-runtime.js';
import { managedAcpDescriptor, readEverythingAcpClient } from '../config/everything-acp.js';

/** Invoke the independent generator as an operator action, never from a caller-facing HTTP route. */
export async function generateAcpWrapper(args: string[], cli = bundledAcpCli) {
  if (!path.isAbsolute(cli))
    throw new Fault(
      'arguments',
      'OAA_EVERYTHING_ACP_CLI must be an absolute executable or JavaScript entry.',
    );
  const out = args.indexOf('--out');
  if (
    out < 1 ||
    !args[out + 1] ||
    args.filter((a) => a === '--out' || a.startsWith('--out=')).length !== 1
  )
    throw new Fault('arguments', 'Use oaa wrap TARGET --out NEW_DIRECTORY exactly once.');
  const directory = path.resolve(args[out + 1]!);
  const exists = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (exists) throw new Fault('output_exists', 'The wrapper destination already exists.');
  const js = /\.[cm]?js$/i.test(cli),
    controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    const child = ownedProcess(
      js ? process.execPath : cli,
      [...(js ? [cli] : []), 'wrap', ...args],
      process.cwd(),
      signal,
      nativeEnvironment({ mode: 'allowlist', allow: [] }),
    );
    // The upstream report contains the full manifest. Return only launch paths and status.
    let size = 0;
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.stdin.end();
    const [code] = await once(child, 'close');
    if (code !== 0 || signal.aborted)
      throw new Fault(
        'arguments',
        'EverythingACP could not generate the wrapper. Check the target, manifest, and new output directory.',
      );
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Fault('invalid_request', 'EverythingACP did not return a wrapper report.');
    }
    const report = z
      .object({
        directory: z.literal(directory),
        status: z.enum(['ready', 'draft']),
        manifest: z.object({ type: z.string() }),
        recordSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .safeParse(raw);
    if (!report.success)
      throw new Fault('invalid_request', 'Unexpected EverythingACP wrapper report.');
    if (cli === bundledAcpCli && !report.data.recordSha256)
      throw new Fault(
        'invalid_request',
        'The bundled generator did not return its wrapper record digest.',
      );
    const standalone = path.join(directory, 'client.json');
    await readEverythingAcpClient(standalone);
    const managed =
      cli === bundledAcpCli &&
      report.data.status === 'ready' &&
      !['pty', 'browser', 'desktop'].includes(report.data.manifest.type);
    if (managed) {
      const descriptor = await managedAcpDescriptor(
        path.join(directory, 'adapter.json'),
        report.data.recordSha256,
      );
      await writePrivate(
        directory,
        'oaa-client.json',
        JSON.stringify(descriptor, null, 2) + '\n',
        true,
      );
    }
    return {
      directory,
      client_file: managed ? path.join(directory, 'oaa-client.json') : standalone,
      standalone_client_file: standalone,
      runtime: managed ? 'bundled' : 'standalone',
      status: report.data.status,
      ...(report.data.recordSha256 ? { record_sha256: report.data.recordSha256 } : {}),
      dependencies_installed: false,
      published: false,
    };
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

/** Operator-only access to the bundled upstream CLI, including offline checks and receipt recovery. */
export async function runBundledAcp(args: string[]) {
  const child = spawn(process.execPath, [bundledAcpCli, ...(args.length ? args : ['--help'])], {
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
    env: nativeEnvironment(),
  });
  const interrupt = () => child.kill('SIGINT'),
    stop = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', stop);
  try {
    const [code, signal] = await once(child, 'close');
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', stop);
  }
}

export async function runAcpWrap(args: string[]) {
  if (!args.length || args.includes('--help')) {
    process.stdout.write(
      'oaa wrap TARGET --out NEW_DIRECTORY [--manifest ADAPTER.json | --type command --args JSON | --operation ID]\n',
    );
    return;
  }
  const binary = process.env.OAA_EVERYTHING_ACP_CLI ?? bundledAcpCli;
  const result = await generateAcpWrapper(args, binary);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
