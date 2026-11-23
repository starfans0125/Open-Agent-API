import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateAcpWrapper } from '../src/client/acp-wrap.js';
import { discoverEverythingAcp, readEverythingAcpClient } from '../src/config/everything-acp.js';
import { bundledAcpHost } from '../src/config/acp-runtime.js';
import { sha } from '../src/core/util.js';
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

test('a recorded managed wrapper checks its packaged program before import and before each launch', async (t) => {
  const { s, post, prepare, register } = await lab(t),
    id = 'recorded-program',
    marker = path.join(s.dir, 'effect-count.txt');
  const program = (word: string) =>
    `import {appendFileSync} from 'node:fs';appendFileSync(${JSON.stringify(marker)},${JSON.stringify(word)});console.log(${JSON.stringify(word)});`;
  await writeFile(path.join(s.dir, 'program.mjs'), program('original'));
  const wrapper = await prepare(id, {
    schemaVersion: 1,
    id,
    name: 'Recorded program',
    type: 'command',
    command: process.execPath,
    args: ['{wrapper}/program.mjs'],
    history: 'none',
  });
  const pin = sha(await readFile(path.join(wrapper.directory, 'wrapper-build.json'))),
    descriptor = JSON.parse(await readFile(wrapper.client_file, 'utf8'));
  assert.equal(wrapper.record_sha256, pin);
  assert.equal(descriptor.args[3], pin);
  const argv = [
    path.resolve('dist/src/cli.js'),
    'acp',
    'check-package',
    wrapper.directory,
    '--record-sha256',
    pin,
  ];
  assert.equal(
    JSON.parse(execFileSync(process.execPath, argv, { encoding: 'utf8' })).status,
    'match',
  );
  await assert.rejects(access(marker), { code: 'ENOENT' });
  await register(id, wrapper.client_file);
  const first = await post('/v1/responses', { model: 'agent/' + id, input: 'local probe' });
  assert.equal(first.status, 'completed');
  assert.equal(first.output[0].content[0].text.trim(), 'original');
  const before = await readFile(marker, 'utf8');
  assert.equal(before, 'original');
  const downgraded = path.join(s.dir, 'no-record-pin.json');
  await writeFile(downgraded, JSON.stringify({ ...descriptor, args: descriptor.args.slice(0, 3) }));
  await assert.rejects(readEverythingAcpClient(downgraded), { code: 'backend_conflict' });
  assert.notEqual(
    spawnSync(process.execPath, descriptor.args.slice(0, 3), { input: '', timeout: 5000 }).status,
    0,
  );
  await writeFile(path.join(wrapper.directory, 'program.mjs'), program('edited'));
  const discovery = await discoverEverythingAcp(wrapper.directory);
  assert.equal(discovery.inspection, 'descriptor');
  assert.equal(
    discovery.data[0]?.ready,
    true,
    'listing checks the descriptor, not every packaged asset',
  );
  const check = spawnSync(process.execPath, argv, { encoding: 'utf8', timeout: 10000 });
  assert.equal(check.status, 1);
  assert.deepEqual(JSON.parse(check.stdout).assets, [{ path: 'program.mjs', status: 'modified' }]);
  await assert.rejects(readEverythingAcpClient(wrapper.client_file), { code: 'backend_conflict' });
  const rejected = await post('/v1/responses', { model: 'agent/' + id, input: 'changed asset' });
  assert.notEqual(rejected.status, 'completed');
  assert.equal(await readFile(marker, 'utf8'), before);
  assert.equal(s.driver.calls, 0);
});

test('an unrecorded legacy descriptor still runs, but does not accept damaged recipe UTF-8', async (t) => {
  const { s, post, register } = await lab(t),
    root = path.join(s.dir, 'legacy'),
    id = 'legacy-record';
  await mkdir(root);
  const manifest = path.join(root, 'adapter.json'),
    client = path.join(root, 'oaa-client.json');
  const text = JSON.stringify({
    schemaVersion: 1,
    id,
    name: 'Legacy sample',
    type: 'command',
    status: 'ready',
    command: process.execPath,
    args: ['-e', "console.log('legacy ok')"],
    history: 'none',
  });
  const desc = (bytes: Buffer | string) => ({
    command: process.execPath,
    args: [bundledAcpHost, manifest, sha(bytes)],
    env: {},
  });
  await writeFile(manifest, text);
  await writeFile(client, JSON.stringify(desc(text)));
  await register(id, client);
  const done = await post('/v1/responses', { model: 'agent/' + id, input: 'probe' });
  assert.equal(done.status, 'completed');
  assert.equal(done.output[0].content[0].text.trim(), 'legacy ok');
  const at = text.indexOf('Legacy sample');
  const damaged = Buffer.concat([
    Buffer.from(text.slice(0, at)),
    Buffer.from([0xff]),
    Buffer.from(text.slice(at + 1)),
  ]);
  await writeFile(manifest, damaged);
  await writeFile(client, JSON.stringify(desc(damaged)));
  await assert.rejects(readEverythingAcpClient(client), { code: 'backend_conflict' });
  assert.notEqual(
    spawnSync(process.execPath, desc(damaged).args, { input: '', timeout: 5000 }).status,
    0,
  );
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
