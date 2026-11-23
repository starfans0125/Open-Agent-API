import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { z } from 'zod';

const root = fileURLToPath(new URL('../', import.meta.url)),
  vendor = path.join(root, 'vendor/everything-acp');
const dist = path.join(root, 'dist'),
  target = path.join(dist, 'everything-acp');
await mkdir(dist, { recursive: true });
const stage = await mkdtemp(path.join(dist, '.eacp-build-'));
async function compile(rel = '') {
  for (const entry of await readdir(path.join(vendor, 'src', rel), { withFileTypes: true })) {
    const child = path.join(rel, entry.name);
    if (entry.isDirectory()) {
      await mkdir(path.join(stage, child));
      await compile(child);
      continue;
    }
    if (!entry.isFile() || !/\.(ts|mjs)$/.test(child))
      throw Error('Unexpected EverythingACP source: ' + child);
    const input = await readFile(path.join(vendor, 'src', child), 'utf8');
    let text = input;
    if (child.endsWith('.ts')) {
      const emitted = ts.transpileModule(input, {
        fileName: child,
        reportDiagnostics: true,
        compilerOptions: {
          target: ts.ScriptTarget.ES2023,
          module: ts.ModuleKind.ESNext,
          verbatimModuleSyntax: true,
        },
      });
      if (emitted.diagnostics?.length) throw Error('Could not compile EverythingACP: ' + child);
      text = emitted.outputText;
    }
    await writeFile(path.join(stage, child.replace(/\.ts$/, '.js')), text, { mode: 0o644 });
  }
}
async function copyWorkbench(rel = 'web') {
  await mkdir(path.join(stage, rel));
  for (const entry of await readdir(path.join(vendor, rel), { withFileTypes: true })) {
    const child = path.join(rel, entry.name);
    if (entry.name.startsWith('.')) throw Error('Unexpected workbench resource: ' + child);
    if (entry.isDirectory()) await copyWorkbench(child);
    else if (entry.isFile() && (entry.name === 'LICENSE' || /\.(css|html|js|svg)$/.test(child))) {
      await copyFile(path.join(vendor, child), path.join(stage, child));
      await chmod(path.join(stage, child), 0o644);
    } else throw Error('Unexpected workbench resource: ' + child);
  }
}
try {
  await compile();
  await chmod(path.join(stage, 'cli.js'), 0o755);
  await copyWorkbench();
  await mkdir(path.join(stage, 'native'));
  const resources = [
    ['native/ax.swift', 'native/ax.swift'],
    ['native/AXObservation.swift', 'native/AXObservation.swift'],
    ['resources/install.mjs', 'install.mjs'],
    ['resources/oaa-stdio.mjs', 'oaa-stdio.mjs'],
    ['resources/oaa-managed.mjs', 'oaa-managed.mjs'],
    ['LICENSE', 'LICENSE'],
    ['resources/upstream-package.json', 'runtime-package.json'],
    ['resources/upstream-lock.json', 'runtime-lock.json'],
    ...['GENERATE.md', 'INTEROP.md', 'KERNEL.md'].map((name) => ['resources/' + name, name]),
  ];
  for (const [src, dst] of resources) {
    await copyFile(path.join(vendor, src), path.join(stage, dst));
    await chmod(path.join(stage, dst), 0o644);
  }
  const { manifestSchema } = await import(pathToFileURL(path.join(stage, 'manifest.js')).href);
  const { describeBuild, inspectKernel } = await import(
    pathToFileURL(path.join(stage, 'kernel.js')).href
  );
  await writeFile(
    path.join(stage, 'adapter.schema.json'),
    JSON.stringify(z.toJSONSchema(manifestSchema), null, 2) + '\n',
  );
  const build = await describeBuild(stage);
  await writeFile(path.join(stage, 'kernel-build.json'), JSON.stringify(build, null, 2) + '\n');
  await inspectKernel(stage);
  const existing = await lstat(target).catch((e) => {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  });
  const old = stage + '.previous';
  if (existing) {
    if (
      !existing.isDirectory() ||
      JSON.parse(await readFile(path.join(target, 'runtime-package.json'), 'utf8')).name !==
        'everything-acp'
    )
      throw Error('Refusing to replace an unrecognized EverythingACP build.');
    const prior = await inspectKernel(target).catch(() => undefined);
    if (prior?.artifactFingerprint === build.artifactFingerprint) {
      console.log('EverythingACP ' + build.packageVersion + ' verified');
    } else {
      await rename(target, old);
      try {
        await rename(stage, target);
      } catch (e) {
        await rename(old, target);
        throw e;
      }
      await rm(old, { recursive: true, force: true });
    }
  } else await rename(stage, target);
} finally {
  await rm(stage, { recursive: true, force: true });
}
