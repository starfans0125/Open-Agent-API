import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sha } from '../src/core/util.js';
import { type InstalledBundle, WorkerBundles } from '../src/fabric/worker-bundles.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent } from './helpers.js';

const asset = Buffer.from('Published file bytes.'.repeat(4_000));
const dataFile = { path: 'assets/note.txt', sha256: sha(asset), content: asset.toString('base64') };
const scratch = (cache: WorkerBundles) =>
  (cache as unknown as { directory: Promise<string> }).directory;

test('the byte budget counts compact manifests, and eviction can still resolve the installed digest', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oaa-compact-fixture-'));
  const make = (description: string, size: number) =>
    makeBundle(agent({ description, instructions: 'i'.repeat(size) }), [dataFile]);
  const first = make('first', 3_000);
  const compact: InstalledBundle = {
    digest: first.digest,
    agent: first.agent,
    files: [{ path: dataFile.path, sha256: dataFile.sha256 }],
  };
  const cache = new WorkerBundles(root, 10, Buffer.byteLength(JSON.stringify(compact)) + 50);
  try {
    await cache.install(first);
    assert.deepEqual(cache.cached(first.digest), compact);
    const second = make('second', 3_000);
    await cache.install(second);
    assert.deepEqual(cache.warm(), [second.digest], 'byte pressure evicts before the count limit');
    assert.equal(cache.cached(first.digest), undefined);
    const [a, b] = await Promise.all([cache.load(first.digest), cache.load(first.digest)]);
    assert.deepEqual(a, compact);
    assert.equal(a, b, 'concurrent cold reads share one verified record');
    assert.deepEqual(cache.warm(), [second.digest], 'execution does not need to rewarm the entry');
    const oversized = make('too large for the test hot budget', 10_000);
    await cache.install(oversized);
    assert.equal((await cache.load(oversized.digest))?.agent.instructions.length, 10_000);
    assert.deepEqual(cache.warm(), [second.digest]);

    const index = await scratch(cache);
    await cache.close();
    await assert.rejects(readFile(path.join(index, first.digest)), { code: 'ENOENT' });
    assert.deepEqual(await readFile(path.join(root, first.digest, dataFile.path)), asset);
    assert.equal(await cache.load(first.digest), undefined);
    await cache.install(first);
    assert.deepEqual(
      cache.cached(first.digest),
      compact,
      'a reused worker starts with a fresh cache',
    );
  } finally {
    await cache.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('manifest scratch is private to this runtime and cannot substitute a different digest', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oaa-sealed-fixture-'));
  const cache = new WorkerBundles(root, 1);
  const replacement = new WorkerBundles(root, 1);
  const marker = 'Synthetic private instruction for sealed cache fixture.';
  const [one, two, three] = [1, 2, 3].map((i) =>
    makeBundle(agent({ description: String(i), instructions: marker }), [dataFile]),
  );
  try {
    for (const bundle of [one!, two!, three!]) await cache.install(bundle);
    const directory = await scratch(cache);
    const sealed = await readFile(path.join(directory, one!.digest));
    assert.equal(sealed.includes(marker), false);
    assert.equal(await replacement.load(one!.digest), undefined);
    await writeFile(path.join(directory, two!.digest), sealed);
    await assert.rejects(cache.load(two!.digest), { code: 'bundle_integrity' });
    assert.equal((await cache.load(one!.digest))?.agent.instructions, marker);
    assert.deepEqual(await readFile(path.join(root, two!.digest, dataFile.path)), asset);
  } finally {
    await replacement.close();
    await cache.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a spill failure preserves the previous install and does not acknowledge the new entry', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oaa-spill-failure-'));
  const cache = new WorkerBundles(root, 1);
  const one = makeBundle(agent({ description: 'still usable' }));
  const two = makeBundle(agent({ description: 'new install' }));
  const disk = cache as unknown as { scratch(): Promise<string> };
  try {
    await cache.install(one);
    const refuse = t.mock.method(disk, 'scratch', () =>
      Promise.reject(Error('fixture disk failure')),
    );
    await assert.rejects(cache.install(two), /fixture disk failure/);
    assert.equal(cache.cached(one.digest)?.digest, one.digest);
    assert.equal(cache.cached(two.digest), undefined);
    assert.equal(await cache.load(two.digest), undefined);
    refuse.mock.restore();
    await cache.install(two);
    assert.equal((await cache.load(one.digest))?.digest, one.digest);
    assert.deepEqual(cache.warm(), [two.digest]);
  } finally {
    await cache.close();
    await rm(root, { recursive: true, force: true });
  }
});
