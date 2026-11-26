import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import test from 'node:test';
import { workerSchema } from '../src/config/config.js';
import type { FilePayload, WorkContext } from '../src/core/contracts.js';
import { readBounded, sha, writePrivate } from '../src/core/util.js';
import { SessionWorkspaces } from '../src/fabric/session-workspaces.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { builtin, makeBundle } from '../src/lang/bundle.js';
import { agent, waitFor } from './helpers.js';

const nodeId = 'fixture';
const owner = 'owner';
const signal = () => new AbortController().signal;
const alias = 'outputs/note.txt';
function file(id: string, text: string, workspacePath?: string): FilePayload {
  const bytes = Buffer.from(text);
  return {
    id,
    name: 'note.txt',
    sha256: sha(bytes),
    content: bytes.toString('base64'),
    workspacePath,
  };
}
const context = (files: FilePayload[], sessionId = 'shared'): WorkContext => ({
  owner,
  sessionId,
  runId: 'resp_fixture',
  digest: 'fixture',
  files,
});
const contents = async (root: string, name: string) =>
  (await readBounded(root, name)).toString('utf8');

test('concurrent worker reads in one session get their own distinct valid attachments', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-workspace-inputs-'));
  const config = workerSchema.parse({ nodeId, owner, dataDir: base });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const workspaces = new SessionWorkspaces(config, async (root, name, bytes, exclusive) => {
    if (name === 'inputs/first/note.txt') {
      started.resolve();
      await release.promise;
    }
    await writePrivate(root, name, bytes, exclusive);
  });
  const worker = new WorkerRuntime(config);
  (worker as unknown as { workspaces: SessionWorkspaces }).workspaces = workspaces;
  const binding = builtin('read_file');
  const bundle = makeBundle(agent({ tools: [binding] }));
  const read = (id: string) =>
    worker.execute(
      {
        kind: 'tool',
        binding,
        arguments: { path: `inputs/${id}/note.txt` },
        context: { ...context([file(id, id)]), digest: bundle.digest },
      },
      signal(),
      async () => {},
    );
  try {
    await worker.install(bundle);
    const first = read('first');
    void first.catch(() => {});
    await Promise.race([
      started.promise,
      first.then(() => assert.fail('first read did not stage')),
    ]);
    const second = read('second');
    const both = Promise.all([first, second]);
    await yieldTurn();
    release.resolve();
    assert.deepEqual(await both, [{ value: { text: 'first' } }, { value: { text: 'second' } }]);
  } finally {
    release.resolve();
    await worker.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('equivalent manifests run in parallel; a new alias waits for all old users without queue jumping', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-workspace-alias-'));
  const writes: string[] = [];
  const workspaces = new SessionWorkspaces(
    { dataDir: base, nodeId, owner },
    async (root, name, data, exclusive) => {
      writes.push(name);
      await writePrivate(root, name, data, exclusive);
    },
  );
  const held = Promise.withResolvers<void>();
  const newHeld = Promise.withResolvers<void>();
  const firstVersion = file('one', 'first', alias);
  const nextVersion = file('two', 'second', alias);
  const appendix = file('appendix', 'extra');
  const original = context([firstVersion, appendix]);
  const entered: string[] = [];
  const checks: Promise<unknown>[] = [];
  const track = <T>(promise: Promise<T>) => {
    checks.push(promise);
    void promise.catch(() => {});
    return promise;
  };
  const readOld = async (root: string) => {
    assert.equal(await contents(root, alias), 'first');
    entered.push('old');
    await held.promise;
    return contents(root, alias);
  };
  try {
    const first = track(workspaces.use(original, signal(), readOld));
    const second = track(workspaces.use(context([appendix, firstVersion]), signal(), readOld));
    await waitFor(() => entered.length === 2);
    assert.equal(writes.length, 2, 'both callers share one stage');
    await assert.rejects(
      workspaces.use(
        context([{ ...firstVersion, allowedNodes: ['different'] }, appendix]),
        signal(),
        readOld,
      ),
      { code: 'data_placement_denied' },
    );

    const changed = track(
      workspaces.use(context([nextVersion]), signal(), async (root) => {
        assert.equal(await contents(root, alias), 'second');
        entered.push('new');
        await newHeld.promise;
        return contents(root, alias);
      }),
    );
    const late = track(
      workspaces.use(original, signal(), async (root) => {
        entered.push('late-old');
        return contents(root, alias);
      }),
    );
    const unrelated = track(
      workspaces.use(
        context([file('elsewhere', 'independent', alias)], 'another'),
        signal(),
        (root) => contents(root, alias),
      ),
    );
    assert.equal(await unrelated, 'independent');
    assert.deepEqual(entered, ['old', 'old']);
    assert.equal(writes.length, 3, 'the waiting phase has not overwritten the old alias');
    held.resolve();
    assert.deepEqual(await Promise.all([first, second]), ['first', 'first']);
    await waitFor(() => entered.includes('new'));
    assert.deepEqual(entered, ['old', 'old', 'new']);
    newHeld.resolve();
    assert.equal(await changed, 'second');
    assert.equal(await late, 'first');
    assert.deepEqual(entered, ['old', 'old', 'new', 'late-old']);
  } finally {
    held.resolve();
    newHeld.resolve();
    await Promise.allSettled(checks);
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('failed staging cannot leave a stale manifest trusted after writing a replaced alias', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-workspace-partial-'));
  const workspaces = new SessionWorkspaces(
    { dataDir: base, nodeId, owner },
    async (root, name, data, exclusive) => {
      if (name === 'inputs/unwritable/note.txt') throw Error('fixture write failure');
      await writePrivate(root, name, data, exclusive);
    },
  );
  const old = context([file('one', 'first', alias)]);
  const changed = context([file('two', 'second', alias), file('unwritable', 'valid')]);
  const use = (ctx: WorkContext) => workspaces.use(ctx, signal(), (root) => contents(root, alias));
  try {
    assert.equal(await use(old), 'first');
    await assert.rejects(use(changed), /fixture write failure/);
    assert.equal(await use(old), 'first');
  } finally {
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('shutdown drains abandoned staging without writing inputs for a cancelled queued manifest', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-workspace-stop-'));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = new AbortController();
  const second = new AbortController();
  const written: string[] = [];
  const workspaces = new SessionWorkspaces(
    { dataDir: base, nodeId, owner },
    async (root, name, data, exclusive) => {
      written.push(name);
      if (name === 'inputs/first/note.txt') {
        started.resolve();
        await release.promise;
      }
      await writePrivate(root, name, data, exclusive);
    },
  );
  const unexpected = async () => assert.fail('cancelled work was executed');
  try {
    const staging = workspaces.use(context([file('first', 'first')]), first.signal, unexpected);
    void staging.catch(() => {});
    await Promise.race([started.promise, staging]);
    const queued = workspaces.use(context([file('queued', 'queued')]), second.signal, unexpected);
    first.abort();
    second.abort();
    await Promise.all([
      assert.rejects(staging, { code: 'cancelled' }),
      assert.rejects(queued, { code: 'cancelled' }),
    ]);
    let done = false;
    const closed = workspaces.close().then(() => {
      done = true;
    });
    await assert.rejects(workspaces.use(context([]), signal(), unexpected), {
      code: 'shutting_down',
    });
    await yieldTurn();
    assert.equal(done, false);
    release.resolve();
    await closed;
    assert.deepEqual(written, ['inputs/first/note.txt']);
    assert.equal(
      await readFile(
        path.join(base, 'sessions', sha(owner).slice(0, 16), 'shared', 'inputs/first/note.txt'),
        'utf8',
      ),
      'first',
    );
  } finally {
    release.resolve();
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});
