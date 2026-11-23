import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { capabilitySchema, type RunEvent } from '../src/core/contracts.js';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, FixtureModel, principal, setup, token, waitFor } from './helpers.js';

export const isWake = (e: RunEvent) =>
  e.type === 'run.queued' && e.data.reason === 'approval_resolved';
export async function guardedFixture(t: TestContext, siblings = 1) {
  const s = await setup(
    new FixtureModel((_a, m) =>
      m.some((x) => x.role === 'tool')
        ? { text: 'done' }
        : {
            calls: Array.from({ length: siblings }, (_, i) => ({
              id: 'call' + i,
              name: 'guarded',
              arguments: { i },
            })),
          },
    ),
    { maxActiveRuns: 1, approvalTimeoutMs: 60000 },
  );
  t.after(() => s.cleanup());
  const base = await s.listen();
  const cap = capabilitySchema.parse({
    id: 'fixture/guarded',
    version: '1',
    description: 'approved local tool',
    placement: 'host-bound',
    nodeId: 'local',
    effect: 'write',
    requiresApproval: true,
    inputSchema: { type: 'object' },
  });
  let effects = 0;
  s.runtime.config.tools.push({
    reference: 'guarded',
    capability: cap,
    handler: { kind: 'read_directory', root: s.dir },
  });
  s.runtime.handlers.set('guarded', async () => ({ value: ++effects }));
  s.store.publish(
    'owner',
    makeBundle(
      agent({
        tools: [
          { name: 'guarded', capability: cap, handler: { kind: 'node', reference: 'guarded' } },
        ],
      }),
    ),
  );
  const key = s.auth.authenticate('Bearer ' + token).keyId!;
  return { s, base, effects: () => effects, active: () => s.auth.keyUsage(key).activeRuns };
}
export async function parkedFixture(t: TestContext, siblings = 1) {
  const f = await guardedFixture(t, siblings),
    { s } = f;
  const reply = await s.request('POST', '/v1/responses', {
    model: 'agent/test',
    input: 'isolated approval wake',
    background: true,
  });
  const id = String(reply.json().id);
  await waitFor(
    () =>
      s.store.run(id).checkpoint.suspension?.kind === 'approval' &&
      s.kernel.stats().executing === 0,
  );
  const a = s.store.approvals(id);
  assert.equal(a.length, siblings);
  const observed: RunEvent[] = [];
  s.store.events.on(id, (e: RunEvent) => {
    if (isWake(e)) observed.push(e);
  });
  return {
    ...f,
    id,
    a,
    observed,
    approve: () => s.kernel.decide(principal, id, a[0]!.id, 'approve'),
  };
}
