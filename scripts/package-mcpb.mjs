import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile, mkdir, mkdtemp, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { registryRecord } from './mcpb-registry.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = 'integrations/mcpb';
const manifest = JSON.parse(await readFile(path.join(root, source, 'manifest.json'), 'utf8'));
registryRecord(manifest, '0'.repeat(64));
const name = `${manifest.name}-${manifest.version}.mcpb`;
if (process.argv.length !== 3 || path.basename(process.argv[2]) !== name)
  throw new Error(`Usage: node scripts/package-mcpb.mjs /existing/directory/${name}`);
const output = path.resolve(process.argv[2]);
const stage = await mkdtemp(path.join(os.tmpdir(), 'oaa-mcpb-build-'));
const fixedTime = new Date('2000-01-01T00:00:00Z');
const members = [];

async function add(file, bytes) {
  const dest = path.join(stage, file);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, bytes, { mode: 0o644, flag: 'wx' });
  await utimes(dest, fixedTime, fixedTime);
  members.push(file);
}

try {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [`${source}/entry.ts`],
    outfile: 'index.mjs',
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    // Bundled CommonJS dependencies can still require Node builtins.
    banner: {
      js: 'import { createRequire as mcpbCreateRequire } from "node:module"; const require = mcpbCreateRequire(import.meta.url);',
    },
    legalComments: 'eof',
    write: false,
    metafile: true,
  });
  await add(manifest.server.entry_point, result.outputFiles[0].contents);
  await add('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  for (const file of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'])
    await add(file, await readFile(path.join(root, file)));

  // Preserve licenses for the dependencies esbuild actually included.
  const packages = new Set(
    Object.keys(result.metafile.inputs).flatMap((input) => {
      const match = input.match(/^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//);
      return match ? [match[1]] : [];
    }),
  );
  for (const pkg of [...packages].sort()) {
    const files = (await readdir(path.join(root, pkg), { withFileTypes: true }))
      .filter(
        (entry) => entry.isFile() && /^(?:licen[cs]e|copying|notice)(?:[._-]|$)/i.test(entry.name),
      )
      .map((entry) => entry.name);
    if (!files.some((file) => /^(?:licen[cs]e|copying)/i.test(file)))
      throw new Error(`Review the bundled license for ${pkg}.`);
    for (const file of files.sort())
      await add(
        `licenses/${pkg.slice('node_modules/'.length)}/${file}`,
        await readFile(path.join(root, pkg, file)),
      );
  }

  const archive = execFileSync('zip', ['-X', '-q', '-D', '-', ...members.sort()], {
    cwd: stage,
    env: { ...process.env, TZ: 'UTC', ZIPOPT: '' },
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  await writeFile(output, archive, { flag: 'wx' });
  console.log(`MCPB SHA-256: ${createHash('sha256').update(archive).digest('hex')}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
