import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(
  await readFile(path.join(cwd, 'integrations/mcpb/manifest.json'), 'utf8'),
);
const filename = `${manifest.name}-${manifest.version}.mcpb`;
const temp = await mkdtemp(path.join(os.tmpdir(), 'oaa-mcpb-check-'));
try {
  const paths = [];
  for (const build of ['first', 'second']) {
    const dir = path.join(temp, build);
    await mkdir(dir);
    const artifact = path.join(dir, filename);
    execFileSync(process.execPath, ['scripts/package-mcpb.mjs', artifact], {
      cwd,
      stdio: 'inherit',
      timeout: 60_000,
    });
    paths.push(artifact);
  }
  assert.ok(
    (await readFile(paths[0])).equals(await readFile(paths[1])),
    'Repeated MCPB builds differ.',
  );
  execFileSync(
    process.execPath,
    [
      '--import',
      './dist/test/setup-locale.js',
      '--test',
      '--test-timeout=30000',
      'dist/test/mcpb-artifact.test.js',
      'dist/test/mcpb-registry.test.js',
    ],
    { cwd, env: { ...process.env, OAA_TEST_MCPB: paths[0] }, stdio: 'inherit', timeout: 45_000 },
  );
} finally {
  await rm(temp, { recursive: true, force: true });
}
