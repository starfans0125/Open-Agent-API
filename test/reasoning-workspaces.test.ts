import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import test from 'node:test';
import { workerSchema } from '../src/config/config.js';
import type { Work, WorkResult } from '../src/core/contracts.js';
import { ReasoningWorkspaces } from '../src/fabric/reasoning-workspaces.js';
import { WorkerRuntime } from '../src/fabric/worker.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent } from './helpers.js';

const prefix = (root: string) => path.join(root, 'reasoning-');
const signal = () => new AbortController().signal;
const directoryOnly = async (directory: string) => directory;

test('cancelled observers do not cancel creation and shutdown waits for the real directory user', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-reasoning-fixture-'));
  const allocate = Promise.withResolvers<void>();
  const using = Promise.withResolvers<string>();
  const leave = Promise.withResolvers<void>();
  const stop = new AbortController();
  let allocations = 0;
  const workspaces = new ReasoningWorkspaces(async () => {
    allocations++;
    await allocate.promise;
    return mkdtemp(prefix(base));
  });
  try {
    await writeFile(path.join(base, 'unrelated'), 'preserve');
    const abandoned = workspaces.use('shared', stop.signal, async () =>
      assert.fail('cancelled caller ran'),
    );
    const live = workspaces.use('shared', signal(), async (directory) => {
      await writeFile(path.join(directory, 'fixture'), 'active');
      using.resolve(directory);
      await leave.promise;
      return readFile(path.join(directory, 'fixture'), 'utf8');
    });
    void live.catch(() => {});
    stop.abort();
    await assert.rejects(abandoned, { code: 'cancelled' });
    assert.equal(allocations, 1);

    const closed = workspaces.close();
    void closed.catch(() => {});
    await assert.rejects(workspaces.use('other', signal(), directoryOnly), {
      code: 'shutting_down',
    });
    allocate.resolve();
    const directory = await Promise.race([
      using.promise,
      live.then(() => assert.fail('directory user exited too early')),
    ]);
    assert.equal(await readFile(path.join(directory, 'fixture'), 'utf8'), 'active');
    leave.resolve();
    assert.equal(await live, 'active');
    await closed;
    assert.deepEqual(await readdir(base), ['unrelated']);
  } finally {
    allocate.resolve();
    leave.resolve();
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('shutdown also drains allocations abandoned by every observer', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-reasoning-abandoned-'));
  const allocate = Promise.withResolvers<void>();
  const caller = new AbortController();
  const workspaces = new ReasoningWorkspaces(async () => {
    await allocate.promise;
    return mkdtemp(prefix(base));
  });
  try {
    const pending = workspaces.use('session', caller.signal, directoryOnly);
    caller.abort();
    await assert.rejects(pending, { code: 'cancelled' });
    let finished = false;
    const close = workspaces.close().then(() => {
      finished = true;
    });
    void close.catch(() => {});
    await yieldTurn();
    assert.equal(finished, false);
    allocate.resolve();
    await close;
    assert.deepEqual(await readdir(base), []);
  } finally {
    allocate.resolve();
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('failed concurrent allocations can retry, and a resumed session keeps its directory', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-reasoning-retry-'));
  let allocations = 0;
  const workspaces = new ReasoningWorkspaces(async () => {
    if (++allocations === 1) throw new Error('fixture allocation failed');
    return mkdtemp(prefix(base));
  });
  const acquire = (session = 'shared') => workspaces.use(session, signal(), directoryOnly);
  try {
    await Promise.all(
      [acquire(), acquire()].map((p) => assert.rejects(p, /fixture allocation failed/)),
    );
    assert.equal(allocations, 1);
    const [first, second] = await Promise.all([acquire(), acquire()]);
    assert.equal(first, second);
    assert.equal(await acquire(), first);
    assert.notEqual(await acquire('another'), first);
    assert.equal(allocations, 3);
    await workspaces.close();
    assert.deepEqual(await readdir(base), []);
  } finally {
    await workspaces.close();
    await rm(base, { recursive: true, force: true });
  }
});

function acpState(result: WorkResult) {
  assert.ok('nativeState' in result && result.nativeState);
  return result.nativeState;
}

test('a tool-free ACP turn resumes in its original worker directory, not a new directory after shutdown', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'oaa-reasoning-acp-'));
  const allow = Promise.withResolvers<void>();
  let allocations = 0;
  let allocatedDirectory = '';
  const reasoning = new ReasoningWorkspaces(async () => {
    allocations++;
    await allow.promise;
    return (allocatedDirectory = await mkdtemp(prefix(base)));
  });
  const worker = new WorkerRuntime(
    workerSchema.parse({
      nodeId: 'reasoning-test',
      concurrency: 2,
      dataDir: path.join(base, 'worker'),
      adapters: {
        fixture: {
          transport: 'acp',
          enabled: true,
          command: process.execPath,
          args: [path.resolve('test/fixtures/acp-agent.mjs'), 'stream'],
        },
      },
    }),
  );
  (worker as unknown as { reasoningWorkspaces: ReasoningWorkspaces }).reasoningWorkspaces =
    reasoning;
  const bundle = makeBundle(
    agent({
      engine: 'adapter/fixture',
      model: 'default',
      access: {
        modes: ['managed'],
        defaultMode: 'managed',
        trust: 'private',
        approval: 'native',
        workspace: 'session',
      },
    }),
  );
  const run = (turn: string, nativeState?: Record<string, unknown>, owner = 'owner') => {
    const work: Work = {
      kind: 'native',
      toolsDisabled: true,
      agent: bundle.agent,
      input: `MARKER:${turn}`,
      nativeState,
      context: {
        runId: `resp_${turn}`,
        sessionId: 'same_session',
        owner,
        digest: bundle.digest,
        files: [],
      },
    };
    return worker.execute(work, AbortSignal.timeout(15_000), async () => {});
  };
  try {
    await worker.install(bundle);
    await assert.rejects(run('wrong_owner', undefined, 'different'), { code: 'invalid_context' });
    assert.equal(allocations, 0);
    const both = Promise.all([run('first'), run('second')]);
    allow.resolve();
    const [first, second] = (await both).map(acpState);
    assert.equal(allocations, 1);
    assert.equal(typeof first!.workspaceIdentity, 'string');
    assert.equal(second!.workspaceIdentity, first!.workspaceIdentity);

    const continued = await run('continued', first);
    assert.equal(acpState(continued).workspaceIdentity, first!.workspaceIdentity);
    assert.equal(acpState(continued).sessionId, first!.sessionId);
    assert.equal(
      'text' in continued && continued.text,
      'ACP fixture turn 2 (model default): continued',
    );
    await worker.close();
    await assert.rejects(readdir(allocatedDirectory), { code: 'ENOENT' });

    await worker.install(bundle);
    await assert.rejects(run('stale_after_shutdown', first), { code: 'native_resume_unsupported' });
  } finally {
    allow.resolve();
    await worker.close();
    await rm(base, { recursive: true, force: true });
  }
});
