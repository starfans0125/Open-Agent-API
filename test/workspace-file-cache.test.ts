import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { workerSchema } from '../src/config/config.js';
import type { FilePayload, WorkContext } from '../src/core/contracts.js';
import { sha, writePrivate } from '../src/core/util.js';
import { SessionWorkspaces } from '../src/fabric/session-workspaces.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';
import { agent } from './helpers.js';

const alias = 'outputs/result.txt';
const inputPath = 'inputs/attached/note.txt';
const signal = () => new AbortController().signal;
const config = (dataDir: string) => workerSchema.parse({ dataDir, nodeId: 'cache-fixture' });
function file(id: string, text: string, workspacePath?: string): FilePayload {
  const bytes = Buffer.from(text);
  return {
    id,
    name: 'note.txt',
    content: bytes.toString('base64'),
    sha256: sha(bytes),
    workspacePath,
  };
}
function context(files: FilePayload[]): WorkContext {
  return { files, owner: 'owner', sessionId: 'same', runId: 'resp_fixture', digest: 'fixture' };
}

test('a new worker phase restores missing declared files without rebuilding the session or dropping its other files', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-prepared-missing-'));
  const worker = new WorkerRuntime(config(base));
  const binding = builtin('read_file');
  const bundle = makeBundle(agent({ tools: [binding] }));
  const manifest = context([
    file('attached', 'input bytes'),
    file('prior_output', 'artifact bytes', alias),
    file('companion', 'companion bytes'),
    file('second_output', 'another artifact', 'outputs/another.txt'),
  ]);
  const run = (name: string) =>
    worker.execute(
      {
        kind: 'tool',
        binding,
        arguments: { path: name },
        context: { ...manifest, digest: bundle.digest },
      },
      signal(),
      async () => {},
    );
  try {
    await worker.install(bundle);
    assert.deepEqual(await run(inputPath), { value: { text: 'input bytes' } });
    const root = path.join(base, 'sessions', sha('owner').slice(0, 16), manifest.sessionId);
    await writeFile(path.join(root, 'unrelated.txt'), 'keep');
    await rm(path.join(root, inputPath));
    assert.deepEqual(await run(inputPath), { value: { text: 'input bytes' } });
    await rm(path.join(root, alias));
    assert.deepEqual(await run(alias), { value: { text: 'artifact bytes' } });
    assert.equal(await readFile(path.join(root, 'unrelated.txt'), 'utf8'), 'keep');
  } finally {
    await worker.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('unchanged files require no read handle; a metadata change verifies just that file', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-prepared-witness-'));
  const workspaces = new SessionWorkspaces(config(base));
  const manifest = context([
    file('attached', 'first'),
    file('other', 'second'),
    file('output', 'third', alias),
    file('output2', 'fourth', 'outputs/second.txt'),
  ]);
  const fs = createRequire(import.meta.url)(
    'node:fs/promises',
  ) as typeof import('node:fs/promises');
  const original = fs.open;
  const realpath = fs.realpath;
  const mkdir = fs.mkdir;
  let roots = 0;
  let creates = 0;
  const reads: string[] = [];
  const mocked = t.mock.method(fs, 'open', (...args: Parameters<typeof original>) => {
    const [target, flags] = args;
    if (typeof flags === 'number' && !(flags & (constants.O_WRONLY | constants.O_RDWR)))
      reads.push(String(target));
    return original(...args);
  });
  const resolved = t.mock.method(fs, 'realpath', (...args: Parameters<typeof realpath>) => {
    roots++;
    return realpath(...args);
  });
  const made = t.mock.method(fs, 'mkdir', (...args: Parameters<typeof mkdir>) => {
    creates++;
    return mkdir(...args);
  });
  syncBuiltinESMExports();
  const activate = () => workspaces.use(manifest, signal(), async (root) => root);
  try {
    const root = await activate();
    reads.length = 0;
    roots = creates = 0;
    assert.equal(await activate(), root);
    assert.deepEqual(reads, []);
    assert.equal(roots, 2, 'resolve the root once, then recheck it');
    assert.equal(creates, 1, 'do not repeat root preparation for each path');
    const touched = path.join(root, inputPath);
    await utimes(touched, new Date(), new Date('2020-01-01T00:00:00Z'));
    await activate();
    assert.deepEqual(
      reads.map((name) => path.basename(path.dirname(name))),
      ['attached'],
    );
    reads.length = 0;
    await activate();
    assert.deepEqual(reads, []);
  } finally {
    mocked.mock.restore();
    resolved.mock.restore();
    made.mock.restore();
    syncBuiltinESMExports();
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});

const batchFiles = () =>
  Array.from({ length: 4 }, (_, i) =>
    file(`output_${i}`, `fixture-${i}`, `outputs/nested/note-${i}.txt`),
  );

test('a parent replaced after the batch has seen its final leaf invalidates the shared observation', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-prepared-parent-change-'));
  const workspaces = new SessionWorkspaces(config(base));
  const manifest = context(batchFiles());
  const fs = createRequire(import.meta.url)(
    'node:fs/promises',
  ) as typeof import('node:fs/promises');
  const stat = fs.lstat;
  let changed = false;
  const root = await workspaces.use(manifest, signal(), async (root) => root);
  const directory = path.join(root, 'outputs', 'nested');
  const mocked = t.mock.method(fs, 'lstat', async (...args: Parameters<typeof stat>) => {
    const observed = await stat(...args);
    if (!changed && String(args[0]).endsWith(path.join('outputs', 'nested', 'note-3.txt'))) {
      changed = true;
      await rename(directory, directory + '-saved');
      await mkdir(directory);
      await writeFile(path.join(directory, 'note-0.txt'), 'new local bytes');
    }
    return observed;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      workspaces.use(manifest, signal(), async () => assert.fail('old directory snapshot passed')),
      { code: 'file_integrity' },
    );
    assert.equal(changed, true);
    assert.equal(await readFile(path.join(directory, 'note-0.txt'), 'utf8'), 'new local bytes');
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('batched metadata checks do not follow a symbolic parent even to matching fixture files', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-prepared-link-parent-'));
  const workspaces = new SessionWorkspaces(config(base));
  const manifest = context(batchFiles());
  try {
    const root = await workspaces.use(manifest, signal(), async (root) => root);
    const directory = path.join(root, 'outputs', 'nested');
    const saved = path.join(base, 'outside-session');
    await rename(directory, saved);
    await symlink(saved, directory, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(
      workspaces.use(manifest, signal(), async () => assert.fail('linked parent passed')),
      { code: 'invalid_path' },
    );
  } finally {
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});

for (const target of ['attachment', 'artifact'] as const)
  test(`an edited ${target} cannot execute or be silently overwritten on repeated activations`, async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-prepared-edit-'));
    const workspaces = new SessionWorkspaces(config(base));
    const isAlias = target === 'artifact';
    const manifest = context([file('attached', 'version-A', isAlias ? alias : undefined)]);
    try {
      const root = await workspaces.use(manifest, signal(), async (root) => root);
      const name = path.join(root, isAlias ? alias : inputPath);
      await writeFile(name, 'version-B');
      await utimes(name, new Date(), new Date('2020-01-01T00:00:00Z'));
      for (let i = 0; i < 2; i++)
        await assert.rejects(
          workspaces.use(manifest, signal(), async () => assert.fail('unverified operation ran')),
          { code: 'file_integrity' },
        );
      assert.equal(await readFile(name, 'utf8'), 'version-B');
    } finally {
      await workspaces.close();
      await rm(base, { recursive: true, force: true });
    }
  });

test('a new file at a missing alias is not overwritten while repair is opening the path', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-prepared-repair-race-'));
  let repairing = false;
  const workspaces = new SessionWorkspaces(config(base), async (...args) => {
    const [root, name, , exclusive] = args;
    if (repairing) {
      assert.equal(exclusive, true);
      await writePrivate(root, name, 'new on-disk bytes', true);
    }
    return writePrivate(...args);
  });
  const manifest = context([file('attached', 'original', alias)]);
  try {
    const root = await workspaces.use(manifest, signal(), async (root) => root);
    await rm(path.join(root, alias));
    repairing = true;
    await assert.rejects(
      workspaces.use(manifest, signal(), async () => assert.fail('replacement passed')),
      { code: 'file_integrity' },
    );
    assert.equal(await readFile(path.join(root, alias), 'utf8'), 'new on-disk bytes');
  } finally {
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('a materialized path is not acknowledged if its bytes change before staging completes', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-prepared-write-race-'));
  const workspaces = new SessionWorkspaces(config(base), async (...args) => {
    await writePrivate(...args);
    await writeFile(path.join(args[0], args[1]), 'different');
  });
  try {
    await assert.rejects(
      workspaces.use(context([file('attached', 'original')]), signal(), async () =>
        assert.fail('changed bytes passed'),
      ),
      { code: 'file_integrity' },
    );
  } finally {
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});
