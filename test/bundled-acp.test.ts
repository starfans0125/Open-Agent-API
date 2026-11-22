import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateAcpWrapper } from '../src/client/acp-wrap.js';
import { discoverEverythingAcp } from '../src/config/everything-acp.js';
import { whichSync } from '../src/core/which.js';
import { restoreLocalBackends } from '../src/fabric/local-backends.js';
import { setup, token, waitFor } from './helpers.js';

async function lab(t: TestContext) {
  const s = await setup(undefined, { approvalTimeoutMs: 120_000 }),
    base = await s.listen();
  t.after(() => s.cleanup());
  const post = async (route: string, body: unknown) => {
    const r = await fetch(base + route, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const json = await r.json();
    assert.ok(r.ok, `${route}: ${r.status} ${JSON.stringify(json.error)}`);
    return json;
  };
  const prepare = async (id: string, manifest: unknown) => {
    const source = path.join(s.dir, id + '.json'),
      out = path.join(s.dir, id + ' wrapper');
    await writeFile(source, JSON.stringify(manifest));
    const report = await generateAcpWrapper([id, '--manifest', source, '--out', out]);
    assert.equal(report.status, 'ready');
    assert.equal(report.runtime, 'bundled');
    assert.equal(report.published, false);
    await assert.rejects(access(path.join(out, 'node_modules')), { code: 'ENOENT' });
    return report;
  };
  const register = async (id: string, file: string, approval: 'auto' | 'ask' = 'auto') => {
    const imported = await post('/v1/local/everything-acp/import', { id, client_file: file });
    assert.equal(imported.enabled, false);
    assert.equal(s.runtime.config.adapters[id]?.transport, 'acp');
    const adapter = s.runtime.config.adapters[id];
    assert.ok(adapter?.transport === 'acp' && adapter.promptMode === 'verbatim');
    await post('/v1/local/backends/' + encodeURIComponent(imported.engine), { enabled: true });
    await post('/v1/agents/publish-native', {
      id: 'agent/' + id,
      engine: imported.engine,
      models: ['default'],
      approvals: approval,
    });
  };
  return { s, post, prepare, register };
}

test('a bundled ACP wrapper writes an exact Git blob only after operator approval', async (t) => {
  const { s, post, prepare, register } = await lab(t),
    git = whichSync('git');
  assert.ok(git);
  const repo = path.join(s.dir, 'object database');
  await mkdir(repo);
  execFileSync(git, ['init', '--quiet', repo]);
  const id = 'git-blob',
    text = 'payload $& {prompt}\nbytes stay unchanged\n';
  const expected = execFileSync(git, ['-C', repo, 'hash-object', '--stdin'], {
    input: text,
    encoding: 'utf8',
  }).trim();
  const report = await prepare(id, {
    schemaVersion: 1,
    id,
    name: 'Git blob',
    type: 'command',
    command: git,
    args: ['-C', repo, 'hash-object', '-w', '--stdin'],
    input: 'stdin',
    output: 'text',
    history: 'none',
  });
  const found = await discoverEverythingAcp(report.directory);
  assert.deepEqual(
    found.data.map((x) => [x.client_file, x.ready]),
    [[report.client_file, true]],
  );
  await register(id, report.client_file, 'ask');
  const execution = s.runtime.advertisement().execution;
  assert.ok(!execution?.toolFreeReasoning?.includes('adapter/' + id));
  assert.ok(!execution?.clientTools?.native.includes('adapter/' + id));
  const created = await post('/v1/responses', {
    model: 'agent/' + id,
    input: text,
    background: true,
  });
  await waitFor(() => s.store.approvals(created.id).some((a) => a.status === 'pending'), 30_000);
  assert.notEqual(spawnSync(git, ['-C', repo, 'cat-file', '-e', expected]).status, 0);
  const approval = s.store.approvals(created.id).find((a) => a.status === 'pending')!;
  await post('/v1/runs/' + created.id + '/actions/' + approval.id, { decision: 'approve' });
  const done = await s.kernel.wait(created.id, false, AbortSignal.timeout(30_000));
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.output[0]?.text.trim(), expected);
  assert.equal(
    execFileSync(git, ['-C', repo, 'cat-file', 'blob', expected], { encoding: 'utf8' }),
    text,
  );
  assert.equal(s.driver.calls, 0);
  await assert.rejects(generateAcpWrapper(['git', '--out', report.directory]), {
    code: 'output_exists',
  });
  const file = path.join(report.directory, 'adapter.json');
  await writeFile(file, (await readFile(file, 'utf8')) + '\n');
  const reimport = await s.request(
    'POST',
    '/v1/local/everything-acp/import',
    { id, client_file: report.client_file },
    token,
    { host: '127.0.0.1' },
  );
  assert.equal(reimport.json().error.code, 'backend_conflict');
  const next = await post('/v1/responses', {
    model: 'agent/' + id,
    input: 'do not run a changed recipe',
  });
  assert.notEqual(next.status, 'completed');
  const adapter = s.runtime.config.adapters[id];
  assert.ok(adapter?.transport === 'acp');
  adapter.enabled = false;
  adapter.args = [...adapter.args, 'other'];
  restoreLocalBackends(s.store.db, s.runtime.config, s.runtime);
  assert.equal(
    adapter.enabled,
    false,
    'a different launch must not inherit enablement just because it uses Node',
  );
});

test('bundled OpenAPI conversion maps a non-ACP JSON operation without invoking it during setup', async (t) => {
  const { s, post, register } = await lab(t),
    seen: unknown[] = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    seen.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ packet: { answer: body.value.split('').reverse().join('') } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const spec = path.join(s.dir, 'api.json'),
    out = path.join(s.dir, 'mapped API'),
    id = 'reverse';
  await writeFile(
    spec,
    JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'reverse', version: '1' },
      servers: [{ url: 'http://127.0.0.1:' + address.port }],
      paths: {
        '/reverse': {
          post: {
            operationId: 'reverse',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['value'],
                    properties: { value: { type: 'string' } },
                  },
                },
              },
            },
            responses: {
              '200': {
                description: 'value',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        packet: { type: 'object', properties: { answer: { type: 'string' } } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }),
  );
  const wrapper = await generateAcpWrapper([
    spec,
    '--operation',
    'reverse',
    '--prompt-field',
    '/value',
    '--reply-path',
    '/packet/answer',
    '--out',
    out,
  ]);
  assert.equal(wrapper.runtime, 'bundled');
  await register(id, wrapper.client_file);
  assert.deepEqual(seen, []);
  const reply = await post('/v1/responses', { model: 'agent/' + id, input: 'abc $&' });
  assert.equal(reply.status, 'completed', JSON.stringify(reply.error));
  assert.equal(reply.output[0].content[0].text, '&$ cba');
  assert.deepEqual(seen, [{ value: 'abc $&' }]);
  assert.equal(s.driver.calls, 0);
});

test('cancelling an active wrapped program stops its process without replay', async (t) => {
  const { s, post, prepare, register } = await lab(t),
    id = 'cancel-program',
    started = path.join(s.dir, 'started'),
    late = path.join(s.dir, 'late');
  const code =
    "const fs=require('node:fs');fs.appendFileSync(process.argv[1],process.pid+'\\n');setTimeout(()=>{fs.writeFileSync(process.argv[2],'late');console.log('late');},60000)";
  const wrapper = await prepare(id, {
    schemaVersion: 1,
    id,
    name: 'Cancellation fixture',
    type: 'command',
    command: process.execPath,
    args: ['-e', code, started, late],
    history: 'none',
  });
  await register(id, wrapper.client_file);
  const run = await post('/v1/responses', {
    model: 'agent/' + id,
    input: 'cancel the owned fixture',
    background: true,
  });
  await waitFor(
    () =>
      access(started).then(
        () => true,
        () => false,
      ),
    30_000,
  );
  const pids = (await readFile(started, 'utf8')).trim().split('\n');
  assert.equal(pids.length, 1);
  const result = await post('/v1/responses/' + run.id + '/cancel', {});
  // Stopping an opaque program cannot establish that it produced no earlier side effects.
  assert.equal(result.status, 'incomplete');
  assert.equal(result.incomplete_details.reason, 'effect_outcome_unknown');
  await waitFor(() => {
    try {
      process.kill(Number(pids[0]), 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }, 20_000);
  await assert.rejects(access(late), { code: 'ENOENT' });
  assert.equal((await readFile(started, 'utf8')).trim(), pids[0]);
  assert.equal(s.driver.calls, 0);
});
