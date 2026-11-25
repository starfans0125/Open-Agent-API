import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GatewayClient } from '../src/client/client.js';
import { ensureCallerKey } from '../src/client/connect.js';
import { ensureQuickstartKey } from '../src/client/provision-caller-key.js';
import { callerScopes, createCallerKey } from '../src/client/onboarding.js';
import { makeBundle } from '../src/lang/bundle.js';
import { sha } from '../src/core/util.js';
import { agent, secondToken, setup, token } from './helpers.js';

const model = 'agent/sample';
const detail = '/v1/models/' + encodeURIComponent(model);
const catalog = (url: string) => url === detail || url === '/v1/models';
type Call = { method: string; path: string; key: string };
async function fixture(t: TestContext) {
  const s = await setup();
  t.after(s.cleanup);
  s.store.publish('owner', makeBundle(agent({ id: model })));
  const admin = new GatewayClient('http://127.0.0.1:9', token);
  const dir = path.join(s.dir, 'keys'),
    file = path.join(dir, 'quickstart.key');
  await mkdir(dir, { mode: 0o700 });
  const fault: {
    intercept?: (call: Call) => Response | undefined;
    after?: (call: Call, response: Response) => Response;
  } = {};
  let issues = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const c = {
      method: init.method ?? 'GET',
      path: new URL(String(input)).pathname,
      key: (new Headers(init.headers).get('authorization') ?? '').replace(/^Bearer /, ''),
    };
    if (c.method === 'POST' && c.path === '/v1/keys') issues++;
    const injected = fault.intercept?.(c);
    if (injected) return injected;
    const r = await s.request(
      c.method as 'GET' | 'POST' | 'DELETE',
      c.path,
      init.body ? JSON.parse(String(init.body)) : undefined,
      c.key,
    );
    const response = new Response(r.statusCode === 204 ? null : r.body, {
      status: r.statusCode,
      headers: { 'content-type': 'application/json' },
    });
    return fault.after?.(c, response) ?? response;
  });
  const quick = () => ensureQuickstartKey(admin, dir, model);
  return {
    s,
    admin,
    dir,
    file,
    fault,
    quick,
    issues: () => issues,
    async original() {
      return createCallerKey(admin, {
        name: 'quickstart',
        agents: ['*'],
        approve: true,
        out: file,
      });
    },
    connect: () =>
      ensureCallerKey(admin, {
        keysDir: dir,
        agentId: model,
        short: 'sample',
        step: '4/4',
        out: () => {},
        t: (_, en) => en,
      }),
  };
}

test('an inconclusive observation never changes the caller file or issues a credential', async (t) => {
  const f = await fixture(t);
  await f.original();
  const before = await readFile(f.file),
    inode = (await lstat(f.file)).ino,
    issued = f.issues();
  const failures = [
    () => new Response('{}', { status: 503 }),
    () => new Response('{}', { status: 429 }),
    () => new Response('<html>unauthorized</html>', { status: 401 }),
    () => Response.json({ error: { code: 'other' } }, { status: 401 }),
    () => new Response('bad json'),
    () => Response.json({ object: 'list', data: [{ id: null }] }),
    () => {
      throw new TypeError('connection dropped');
    },
  ];
  for (const fail of failures) {
    f.fault.intercept = (c) => (catalog(c.path) ? fail() : undefined);
    await assert.rejects(f.quick(), { code: 'caller_key_unverified' });
    await assert.rejects(f.connect(), { code: 'caller_key_unverified' });
  }
  assert.equal(f.issues(), issued);
  assert.ok((await readFile(f.file)).equals(before));
  assert.equal((await lstat(f.file)).ino, inode);
  assert.deepEqual(await readdir(f.dir), ['quickstart.key']);
});

test('a restricted key is not widened; connect may reuse a separately confirmed scoped key', async (t) => {
  const f = await fixture(t);
  await createCallerKey(f.admin, { name: 'restricted', agents: ['agent/another'], out: f.file });
  const before = await readFile(f.file);
  await assert.rejects(f.quick(), { code: 'scope_denied' });
  assert.equal(f.issues(), 1);
  assert.ok((await readFile(f.file)).equals(before));
  const scoped = await f.connect();
  assert.equal(scoped, path.join(f.dir, 'sample.key'));
  assert.equal(f.issues(), 2);
  f.fault.intercept = (c) =>
    c.key === before.toString().trim() && catalog(c.path)
      ? new Response('{}', { status: 503 })
      : undefined;
  assert.equal(await f.connect(), scoped);
  assert.equal(f.issues(), 2);
});

test('checking one known caller grant does not download the whole model catalog', async (t) => {
  const f = await fixture(t);
  await f.original();
  for (let i = 0; i < 255; i++)
    f.s.store.publish(
      'owner',
      makeBundle(agent({ id: 'agent/bench-' + String(i).padStart(3, '0') })),
    );
  const seen: string[] = [];
  let bodyBytes: Promise<number> | undefined;
  f.fault.after = (c, r) => {
    seen.push(c.path);
    bodyBytes = r
      .clone()
      .arrayBuffer()
      .then((b) => b.byteLength);
    return r;
  };
  assert.ok((await f.quick()).reused);
  assert.deepEqual(seen, [detail]);
  const list = await f.s.request(
    'GET',
    '/v1/models',
    undefined,
    (await readFile(f.file, 'utf8')).trim(),
  );
  assert.equal(list.json().data.length, 256);
  assert.ok(bodyBytes);
  assert.ok((await bodyBytes) < Buffer.byteLength(list.body) / 100);
  assert.equal(f.issues(), 1);
  assert.equal(f.s.driver.calls, 0);
});

test('only an unsupported model detail request falls back to a verified legacy list', async (t) => {
  const f = await fixture(t);
  await f.original();
  for (const status of [404, 405, 501]) {
    const seen: string[] = [];
    f.fault.intercept = (c) => {
      seen.push(c.path);
      return c.path === detail
        ? Response.json({ error: { code: 'route_not_found' } }, { status })
        : undefined;
    };
    assert.ok((await f.quick()).reused);
    assert.deepEqual(seen, [detail, '/v1/models']);
  }
  for (const response of [
    () => new Response('{}', { status: 503 }),
    () => Response.json({ object: 'model', id: 'agent/wrong' }),
  ]) {
    const seen: string[] = [];
    f.fault.intercept = (c) => {
      seen.push(c.path);
      return c.path === detail ? response() : undefined;
    };
    await assert.rejects(f.quick(), { code: 'caller_key_unverified' });
    assert.deepEqual(seen, [detail]);
  }
  f.fault.intercept = (c) =>
    c.path === detail ? new Response('{}', { status: 404 }) : new Response('{}', { status: 502 });
  await assert.rejects(f.quick(), { code: 'caller_key_unverified' });
  assert.equal(f.issues(), 1);
});

test('connect preserves a revoked original and reuses one agent-scoped replacement', async (t) => {
  const f = await fixture(t),
    file = path.join(f.dir, 'sample.key');
  const first = await createCallerKey(f.admin, { name: 'existing', agents: [model], out: file });
  const before = await readFile(file);
  assert.equal((await f.s.request('DELETE', '/v1/keys/' + first.id)).statusCode, 204);
  const [a, b] = await Promise.all([f.connect(), f.connect()]);
  assert.equal(a, path.join(f.dir, '.oaa-connect', 'sample.key'));
  assert.equal(a, b);
  assert.equal(await f.connect(), a);
  assert.equal(f.issues(), 2);
  assert.ok((await readFile(file)).equals(before));
  const me = (
    await f.s.request('GET', '/v1/me', undefined, (await readFile(a, 'utf8')).trim())
  ).json();
  assert.deepEqual(me.principal.agents, [model]);
  assert.deepEqual(me.principal.scopes, callerScopes(true));
});

test('concurrent quickstarts create a single key and retain the stable file on reuse', async (t) => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.quick(), f.quick()]);
  assert.deepEqual([a.reused, b.reused].sort(), [false, true]);
  assert.equal(f.issues(), 1);
  const me = (
    await f.s.request('GET', '/v1/me', undefined, (await readFile(f.file, 'utf8')).trim())
  ).json();
  assert.deepEqual(me.principal.scopes, callerScopes(true));
  assert.deepEqual(me.principal.agents, ['*']);
  assert.ok(!(await readdir(f.dir)).some((n) => n.endsWith('.pending')));
});

test('an accepted issuance with a lost acknowledgement is not blindly issued a second time', async (t) => {
  const f = await fixture(t),
    key = await f.original(),
    before = await readFile(f.file);
  await f.s.request('DELETE', '/v1/keys/' + key.id);
  f.fault.after = (c, r) =>
    c.path === '/v1/keys' && c.method === 'POST' && r.ok ? new Response('{}', { status: 503 }) : r;
  await assert.rejects(f.quick(), { code: 'caller_key_recovery_required' });
  await assert.rejects(f.quick(), { code: 'caller_key_recovery_required' });
  assert.equal(f.issues(), 2);
  assert.ok((await readFile(f.file)).equals(before));
  const active = (await f.s.request('GET', '/v1/keys'))
    .json()
    .data.filter((k: { name: string }) => k.name === 'quickstart');
  assert.equal(active.length, 1);
  assert.notEqual(active[0].id, key.id, 'only the accepted, unclaimed replacement remains active');
});

test('a staged replacement survives an interrupted identity check and resumes without minting another', async (t) => {
  const f = await fixture(t),
    key = await f.original(),
    before = await readFile(f.file);
  await f.s.request('DELETE', '/v1/keys/' + key.id);
  f.fault.intercept = (c) =>
    c.path === '/v1/me' ? new Response('{}', { status: 503 }) : undefined;
  await assert.rejects(f.quick(), { code: 'caller_key_unverified' });
  assert.ok((await readFile(f.file)).equals(before));
  assert.equal(f.issues(), 2);
  const staged = await readFile(
    path.join(f.dir, '.oaa-quickstart-' + sha(before) + '.pending', 'issued.key'),
  );
  delete f.fault.intercept;
  assert.deepEqual(await f.quick(), { file: f.file, reused: false });
  assert.equal(f.issues(), 2);
  assert.ok((await readFile(f.file)).equals(staged));
  assert.equal(
    (await f.s.request('GET', '/v1/models', undefined, staged.toString().trim())).statusCode,
    200,
  );
  assert.deepEqual(await f.quick(), { file: f.file, reused: true });
});

test('an administrator credential in a pending directory is never installed as a caller', async (t) => {
  const f = await fixture(t),
    pending = path.join(f.dir, '.oaa-quickstart-new.pending');
  await mkdir(pending, { mode: 0o700 });
  await writeFile(path.join(pending, 'issued.key'), token, { mode: 0o600 });
  await assert.rejects(f.quick(), { code: 'caller_key_recovery_required' });
  assert.equal(f.issues(), 0);
  await assert.rejects(lstat(f.file), { code: 'ENOENT' });
});

test('setup does not replace an unrecognized file just because the gateway rejects its contents', async (t) => {
  const f = await fixture(t),
    bytes = 'operator-owned-file-left-at-this-path\n';
  await writeFile(f.file, bytes, { mode: 0o600 });
  await assert.rejects(f.quick(), { code: 'caller_key_recovery_required' });
  assert.equal(f.issues(), 0);
  assert.ok((await readFile(f.file, 'utf8')) === bytes);
});

test('a staged caller with identical grants but a different owner cannot be adopted', async (t) => {
  const f = await fixture(t),
    pending = path.join(f.dir, '.oaa-quickstart-new.pending');
  await mkdir(pending, { mode: 0o700 });
  await createCallerKey(new GatewayClient(f.admin.url, secondToken), {
    name: 'quickstart',
    agents: ['*'],
    approve: true,
    out: path.join(pending, 'issued.key'),
  });
  await assert.rejects(f.quick(), { code: 'caller_key_recovery_required' });
  assert.equal(f.issues(), 1);
  await assert.rejects(lstat(f.file), { code: 'ENOENT' });
});
