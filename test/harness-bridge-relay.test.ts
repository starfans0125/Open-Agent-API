import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { AcpTimings } from '../src/engines/acp.js';
import { openCallerRelay } from '../src/engines/caller-relay.js';
import type { WorkEvent } from '../src/core/contracts.js';
import { setup, token, waitFor } from './helpers.js';

// 调用方工具中继的稳健性（docs/harness.md「限制」）：等待期间的进度通知，智能体放弃调用后的收尾。
// 起子进程（中继、假智能体），只用 Unix 域套接字，不监听 TCP 端口。

const fixture = path.resolve('test/fixtures/acp-caller-agent.mjs');
const fast: AcpTimings = { handshakeTimeoutMs: 5_000, cancelGraceMs: 1_000, exitGraceMs: 1_000 };
const BRIDGE = { 'x-oaa-client-tools': 'bridge' };
const EDIT = {
  type: 'function',
  function: {
    name: 'edit-file',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
  },
};

test('mcp-relay: a waiting tools/call with a progressToken receives progress notifications', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oaa-relay-progress-'));
  let answer = Promise.withResolvers<Record<string, unknown>>();
  const events: WorkEvent[] = [];
  const relay = await openCallerRelay(
    dir,
    [{ name: 'lint', parameters: { type: 'object' } }],
    async (event) => {
      events.push(event);
      return await answer.promise;
    },
  );
  const client = new Client({ name: 'progress-test', version: '1.0.0' });
  try {
    const [cli, ...rest] = relay.server.args as [string, ...string[]];
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, ...rest, '--progress-interval-ms', '40'],
        stderr: 'pipe',
      }),
    );
    const progress: { progress: number; message?: string }[] = [];
    const text = '\u4e2d\ud83d\ude42';
    const call = client.callTool({ name: 'lint', arguments: { text } }, undefined, {
      onprogress: (p) => progress.push(p),
      timeout: 10_000,
    });
    await waitFor(() => progress.length >= 3, 5_000);
    assert.deepEqual(
      progress.slice(0, 3).map((p) => p.progress),
      [1, 2, 3],
    );
    assert.ok(progress.every((p) => typeof p.message === 'string' && p.message.length > 0));
    assert.deepEqual(events[0]?.data.arguments, { text });
    answer.resolve({ output: text });
    const result = await call;
    assert.deepEqual(result.content, [{ type: 'text', text }]);
    const after = progress.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(progress.length, after, 'no progress after the call ended');

    // 没有 progressToken（不传 onprogress）时不发进度通知。
    const notifications: unknown[] = [];
    client.fallbackNotificationHandler = async (n) => void notifications.push(n);
    answer = Promise.withResolvers<Record<string, unknown>>();
    const quiet = client.callTool({ name: 'lint', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 150));
    answer.resolve({ output: 'x' });
    assert.deepEqual((await quiet).content, [{ type: 'text', text: 'x' }]);
    assert.equal(events.length, 2);
    assert.equal(notifications.length, 0);
  } finally {
    await client.close().catch(() => {});
    await relay.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('mcp-relay: a worker disconnect settles pending calls without rewriting completed results', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oaa-relay-disconnect-'));
  const hold = Promise.withResolvers<Record<string, unknown>>();
  const abandonAck = Promise.withResolvers<Record<string, unknown>>();
  const seen: string[] = [];
  const abandoned: string[] = [];
  const relay = await openCallerRelay(
    dir,
    [{ name: 'echo', parameters: { type: 'object' } }],
    async (event) => {
      if (event.data.abandoned) {
        abandoned.push(String(event.data.relay_call_id));
        return await abandonAck.promise;
      }
      const arguments_ = event.data.arguments as { value?: string };
      const value = String(arguments_.value);
      seen.push(value);
      return value === 'completed' ? { output: value } : await hold.promise;
    },
  );
  const client = new Client({ name: 'relay-disconnect-test', version: '1.0.0' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: relay.server.command,
        args: [...relay.server.args, '--progress-interval-ms', '30'],
        stderr: 'pipe',
      }),
    );
    const completed = await client.callTool({ name: 'echo', arguments: { value: 'completed' } });
    const progress = new Set<string>();
    const pending = Promise.allSettled(
      ['one', 'two'].map((value) =>
        client.callTool({ name: 'echo', arguments: { value } }, undefined, {
          onprogress: () => void progress.add(value),
          timeout: 5_000,
        }),
      ),
    );
    await waitFor(() => progress.size === 2 && seen.length === 3);
    let finished = false;
    const closing = relay.close().then(() => (finished = true));
    await waitFor(() => abandoned.length === 2);
    assert.equal(new Set(abandoned).size, 2);
    assert.equal(finished, false, 'relay close waits for pending abandonment acknowledgements');
    abandonAck.resolve({});
    await closing;

    for (const settled of await pending) {
      if (settled.status === 'fulfilled') {
        assert.equal(settled.value.isError, true);
        assert.deepEqual(settled.value.content, [
          { type: 'text', text: 'The relay lost its connection to the worker.' },
        ]);
      } else assert.match(String(settled.reason), /Connection closed/i);
    }
    assert.deepEqual(completed.content, [{ type: 'text', text: 'completed' }]);
    assert.deepEqual(seen.sort(), ['completed', 'one', 'two']);
  } finally {
    hold.resolve({ output: 'late' });
    abandonAck.resolve({});
    await client.close().catch(() => {});
    await relay.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('mcp-relay drops a cancelled request before its write batch without dropping its sibling', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oaa-relay-cancel-queue-'));
  const seen: unknown[] = [];
  const relay = await openCallerRelay(
    dir,
    [{ name: 'echo', parameters: { type: 'object' } }],
    async ({ data }) => {
      seen.push(data.arguments);
      return { output: 'sibling' };
    },
  );
  const child = spawn(relay.server.command, relay.server.args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
  child.stderr.resume();
  const received: { id?: number; result?: { content?: unknown } }[] = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => received.push(JSON.parse(line)));
  const send = (...messages: Record<string, unknown>[]) =>
    child.stdin.write(
      messages.map((msg) => JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n').join(''),
    );
  try {
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'fixture', version: '1' },
      },
    });
    await waitFor(() => received.some((msg) => msg.id === 1 && msg.result !== undefined));
    send(
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/call', params: { name: 'echo', arguments: { value: 'cancelled' } } },
      { method: 'notifications/cancelled', params: { requestId: 2 } },
      { id: 3, method: 'tools/call', params: { name: 'echo', arguments: { value: 'sibling' } } },
    );
    await waitFor(() => received.some((msg) => msg.id === 3));
    assert.deepEqual(seen, [{ value: 'sibling' }]);
    assert.deepEqual(received.find((msg) => msg.id === 3)?.result?.content, [
      { type: 'text', text: 'sibling' },
    ]);
    assert.equal(
      received.some((msg) => msg.id === 2),
      false,
    );
    child.stdin.end();
    assert.equal(await exited, 0);
  } finally {
    lines.close();
    await relay.close();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});

test('acp bridge: an agent that abandons a waiting call ends that call, not the run', async () => {
  const s = await setup(undefined, { approvalTimeoutMs: 15_000 });
  try {
    const entry = () => ({
      transport: 'acp' as const,
      command: process.execPath,
      args: [fixture],
      enabled: true,
    });
    s.config.localWorker!.adapters.caller = entry();
    s.runtime.config.adapters.caller = entry();
    s.runtime.acpTimings = fast;
    const published = await s.request('POST', '/v1/agents/publish-native', {
      id: 'agent/caller',
      engine: 'adapter/caller',
      models: ['default'],
    });
    assert.equal(published.statusCode, 200, published.body);
    const prompt = `Do it.\nSCRIPT:${JSON.stringify({
      groups: [[{ name: 'edit-file', arguments: { path: 'a.ts' } }]],
      abandonAfterMs: 400,
      holdMs: 1_500,
    })}`;
    const chat = (messages: unknown[]) =>
      s.request(
        'POST',
        '/v1/compat/chat/completions',
        { model: 'agent/caller', tools: [EDIT], messages },
        token,
        BRIDGE,
      );
    const first = await chat([{ role: 'user', content: prompt }]);
    assert.equal(first.statusCode, 200, first.body);
    const runId = first.headers['x-run-id'] as string;
    const [call] = first.json().choices[0].message.tool_calls;
    assert.equal(s.store.run(runId).status, 'requires_action');

    await waitFor(
      () => s.store.steps(runId).find((x) => x.name === 'edit-file')?.status === 'failed',
      5_000,
    );
    const step = s.store.steps(runId).find((x) => x.name === 'edit-file')!;
    assert.equal(step.error, 'client_tool_abandoned');
    const failed = s.store.history(runId).find((e) => e.type === 'tool.failed')!;
    assert.deepEqual(failed.data, {
      step_id: step.id,
      code: 'client_tool_abandoned',
      uncertain: false,
    });
    assert.equal(s.store.approvals(runId)[0]!.status, 'expired');
    assert.equal(s.store.run(runId).status, 'in_progress', 'the agent keeps working');

    // 回传过期的 call_id 不续接这个运行：按新请求处理。
    const late = await chat([
      { role: 'user', content: 'Do it.\nSCRIPT:{"groups":[]}' },
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: 'too late' },
    ]);
    assert.equal(late.statusCode, 200, late.body);
    assert.notEqual(late.headers['x-run-id'], runId, 'not continued');

    await s.kernel.wait(runId);
    const final = s.store.run(runId);
    assert.equal(final.status, 'completed', JSON.stringify(final.error));
    assert.match(final.output.map((m) => m.text).join(''), /Gave up on the caller tool/);
  } finally {
    await s.cleanup();
  }
});
