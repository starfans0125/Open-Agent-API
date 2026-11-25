import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBundle, Run } from '../src/core/contracts.js';
import { sleep } from '../src/core/util.js';
import { createGateway } from '../src/gateway/server.js';
import { callDelegate, type DelegateRuntime } from '../src/kernel/delegate.js';
import { nativeStepId } from '../src/kernel/native-turn.js';
import { stepIdFor } from '../src/kernel/run-state.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup, token } from './helpers.js';

const adapter = 'adapter/acp-planner';
const planning = { 'oaa.tools_disabled': 'true' };
const restarted = { code: 'gateway_restarted', message: 'Fixture was interrupted.' };

function runFor(bundle: AgentBundle, id: string, status: Run['status']): Run {
  return {
    id: `resp_${id}`,
    sessionId: `session_${id}`,
    owner: 'owner',
    agentId: bundle.agent.id,
    digest: bundle.digest,
    previousId: null,
    status,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    input: id,
    fileIds: [],
    artifactIds: [],
    output: [],
    usage: null,
    error: status === 'interrupted' ? restarted : null,
    metadata: { ...planning },
    route: {
      id: 'default',
      model: bundle.agent.model,
      provider: bundle.agent.provider,
      mode: 'auto',
    },
    checkpoint: { messages: [], phase: 'model', turn: 0, execution: 'host', grantedAgents: ['*'] },
  };
}

test('restart and manual resume keep unfinished legacy adapter planning steps for reconciliation', async () => {
  const s = await setup();
  let next: Awaited<ReturnType<typeof createGateway>> | undefined;
  try {
    const bundle = makeBundle(agent({ engine: adapter, provider: 'native', model: 'default' }));
    s.store.publish('owner', bundle);
    const cases = [
      { id: 'inflight', run: 'in_progress', step: 'running', durable: true, started: true },
      { id: 'legacy_durable', run: 'interrupted', step: 'pending', durable: true, started: true },
      { id: 'legacy_manual', run: 'interrupted', step: 'pending', durable: false, started: true },
      { id: 'legacy_queued', run: 'queued', step: 'pending', durable: false, started: true },
      { id: 'failed_close', run: 'interrupted', step: 'failed', durable: true, started: true },
      { id: 'never_sent', run: 'interrupted', step: 'pending', durable: true, started: false },
      { id: 'known_result', run: 'interrupted', step: 'completed', durable: true, started: true },
    ] as const;
    const ids = new Map<string, Run>();
    for (const c of cases) {
      const run = runFor(bundle, c.id, c.run);
      ids.set(c.id, run);
      if (c.durable)
        run.checkpoint.durability = {
          deadlineAt: Date.now() + 60_000,
          attempts: 0,
          maxAttempts: 3,
        };
      const completed = c.step === 'completed';
      if (completed) run.output = [{ id: 'msg_known', text: 'Saved plan.', status: 'completed' }];
      s.store.createRun(run);
      s.store.step({
        id: nativeStepId(run),
        runId: run.id,
        callId: 'native',
        name: adapter,
        effect: c.id === 'failed_close' ? 'unknown' : 'read',
        status: c.step,
        arguments: { model: 'default' },
        ...(c.started ? { nodeId: 'planner', startedAt: Date.now() } : {}),
        ...(completed ? { result: { value: { text: 'Saved plan.' } } } : {}),
      });
    }
    await s.app.close();
    next = await createGateway(s.config);
    const workStarted: string[] = [];
    next.hub.addLocal(
      {
        nodeId: 'planner',
        owner: 'owner',
        token: 'planner-fixture',
        agents: ['*'],
        capabilities: ['*'],
      },
      {
        advertisement: () => ({
          nodeId: 'planner',
          providers: [],
          natives: [adapter],
          capabilities: [],
          warm: [],
          concurrency: 1,
          execution: {
            builtins: [],
            scripts: [],
            toolSelection: true,
            agentPolicyVersion: 1,
            nativeModels: { [adapter]: { mode: 'declared' } },
            toolFreeReasoning: [adapter],
          },
        }),
        install: async () => {},
        close: async () => {},
        execute: async (work) => {
          assert.equal(work.kind, 'native');
          assert.equal(work.toolsDisabled, true);
          workStarted.push(work.context.runId);
          return { text: 'Fixture planned.', nativeState: {}, usage: null };
        },
      },
    );
    await next.app.ready();
    next.kernel.start();
    const get = (id: string) => ids.get(id)!;
    const request = (url: string, payload?: object) =>
      next!.app.inject({
        method: 'POST',
        url,
        ...(payload ? { payload } : {}),
        headers: { authorization: `Bearer ${token}` },
      });
    assert.equal((await next.kernel.wait(get('legacy_queued').id)).status, 'interrupted');
    assert.equal((await next.kernel.wait(get('never_sent').id)).status, 'completed');
    const known = await next.kernel.wait(get('known_result').id);
    assert.equal(known.status, 'completed');
    assert.equal(known.output[0]?.text, 'Saved plan.');
    assert.deepEqual(workStarted, [get('never_sent').id]);
    assert.equal(next.store.getStep(nativeStepId(get('never_sent')))?.effect, 'unknown');

    for (const id of [
      'inflight',
      'legacy_durable',
      'legacy_manual',
      'legacy_queued',
      'failed_close',
    ]) {
      const run = get(id);
      const blocked = await request(`/v1/runs/${run.id}/resume`);
      assert.equal(blocked.statusCode, 409, blocked.body);
      assert.equal(blocked.json().error.code, 'reconciliation_required');
      const saved = next.store.run(run.id);
      assert.equal(saved.status, 'interrupted');
      if (run.checkpoint.durability) {
        assert.equal(saved.checkpoint.durability?.attempts, 0);
        assert.equal(saved.metadata['oaa.recovery'], 'reconciliation_required');
      }
      const step = next.store.getStep(nativeStepId(run));
      assert.equal(step?.status, 'uncertain');
      assert.equal(step.effect, 'unknown');
      assert.equal(step.nodeId, 'planner');
    }
    assert.deepEqual(workStarted, [get('never_sent').id]);

    const manual = get('legacy_manual');
    const reconciled = await request(`/v1/runs/${manual.id}/reconcile`, {
      step_id: nativeStepId(manual),
      outcome: 'not_executed',
    });
    assert.equal(reconciled.statusCode, 200, reconciled.body);
    const resumed = await request(`/v1/runs/${manual.id}/resume`);
    assert.ok(resumed.statusCode < 300, resumed.body);
    assert.equal((await next.kernel.wait(manual.id)).status, 'completed');
    assert.deepEqual(workStarted, [get('never_sent').id, manual.id]);
  } finally {
    await next?.app.close();
    await s.cleanup();
  }
});

for (const timesOut of [false, true])
  test(
    timesOut
      ? 'a delegated adapter planner timeout preserves the original unresolved child'
      : 'legacy delegated planner recovery uses the original child engine, not a republished alias',
    async () => {
      const s = await setup();
      try {
        const parentBundle = makeBundle(agent({ id: 'agent/parent' }));
        const original = makeBundle(
          agent({ engine: adapter, id: 'agent/planner', provider: 'native', model: 'default' }),
        );
        const current = makeBundle(agent({ id: 'agent/planner' }));
        s.store.publish('owner', parentBundle);
        s.store.publish('owner', original);
        const parent = runFor(parentBundle, 'parent', 'in_progress');
        const child = runFor(original, 'child', timesOut ? 'in_progress' : 'interrupted');
        const name = 'orchestrate_plan';
        const stepId = stepIdFor(parent.id, parent.checkpoint.turn, name);
        child.metadata['oaa.parent_run_id'] = parent.id;
        child.metadata['oaa.delegate_name'] = name;
        child.checkpoint.parentStepId = stepId;
        child.checkpoint.delegationDepth = 1;
        s.store.createRun(parent);
        s.store.createRun(child);
        s.store.step({
          id: stepId,
          runId: parent.id,
          callId: name,
          name,
          effect: 'read',
          status: 'pending',
          arguments: { task: 'plan' },
          childRunId: child.id,
        });
        s.store.publish('owner', current);
        assert.equal(s.store.bundle('owner', original.agent.id).agent.engine, 'kernel');
        assert.equal(
          s.store.bundle('owner', original.agent.id, child.digest).agent.engine,
          adapter,
        );
        const noNewChild = () => assert.fail('An unconfirmed child may not be replaced or rerun.');
        const rt: DelegateRuntime = {
          store: s.store,
          submit: noNewChild,
          wait: timesOut
            ? async (_id, _includeActions, signal) => {
                await sleep(60_000, signal);
                return assert.fail('The fixture must be stopped by the wait deadline.');
              }
            : noNewChild,
          cancel: timesOut ? async () => child : noNewChild,
          providerKey: () => undefined,
          closing: () => false,
          prioritize: timesOut ? () => {} : noNewChild,
          lendSlot: timesOut ? () => {} : noNewChild,
          reclaimSlot: timesOut ? async () => {} : noNewChild,
        };
        await assert.rejects(
          callDelegate(
            rt,
            parent,
            { name, agent: original.agent.id, description: '', timeoutMs: 50, forwardFiles: false },
            { id: name, name, arguments: { task: 'plan' } },
            new AbortController().signal,
            { progressed: false },
            { metadata: planning },
          ),
          { code: timesOut ? 'delegate_timeout' : 'effect_outcome_unknown', uncertain: true },
        );
        const receipt = s.store.getStep(stepId);
        assert.equal(receipt?.effect, 'unknown');
        assert.equal(receipt.status, 'uncertain');
        assert.equal(receipt.childRunId, child.id);
      } finally {
        await s.cleanup();
      }
    },
  );
