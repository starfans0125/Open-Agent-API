import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { agentSchema, type AgentBundle } from '../src/core/contracts.js';
import { canonical, sha } from '../src/core/util.js';
import { makeBundle, validateBundle } from '../src/lang/bundle.js';
import { Store } from '../src/store/store.js';
import { readSkillManifest } from '../src/store/skill-exports.js';
import { setup, token } from './helpers.js';

const exec = promisify(execFile),
  cli = path.resolve('dist/src/cli.js');
const names = ['z.txt', '\u8bf4\u660e.txt', '\u00e4.txt'];
const definition = () => ({
  id: 'agent/notes',
  description: 'Local notes',
  instructions: 'Use the selected fields.',
  model: 'fixture',
  provider: 'fixture',
  outputSchema: {
    type: 'object',
    properties: Object.fromEntries(
      ['name', '\u8bf4\u660e', '\u72b6\u6001', 'z', '\u00e4', '\u00e5'].map((k) => [
        k,
        { type: 'string' },
      ]),
    ),
  },
});
const asset = (name: string) => {
  const b = Buffer.from('Note: ' + name + '\n');
  return { path: name, sha256: sha(b), content: b.toString('base64') };
};
// Captured from the unmodified 0.0.74 CLI; the old file list is signed in its original order.
const old = {
  'en-US': {
    digest: 'aa99c11e4632b929177450c1e01e710edde30f3f728d213bc7927aef70eda06f',
    order: [2, 0, 1],
  },
  'zh-CN': {
    digest: 'd07d89b1a18e41109e229e41ce016c6db56e21e6aaea7aa25d391f87a9fef27a',
    order: [1, 2, 0],
  },
  'sv-SE': {
    digest: '1820cede719531cecdaa3cb5c75c13f389fad4d173826c8f938879050b9bd814',
    order: [0, 2, 1],
  },
};
const portable = 'd045e8c07f6f69dfc724782f1e51dc5cf6a3f1a23e44677cab94c00d03ffbf82';
const legacy = (tag: keyof typeof old): AgentBundle => ({
  format: 'oaa.bundle.v1',
  agent: agentSchema.parse(definition()),
  files: old[tag].order.map((i) => asset(names[i]!)),
  digest: old[tag].digest,
});
const env = (tag: string) => ({
  ...process.env,
  LANG: tag,
  LC_ALL: tag,
  OAA_LOCALE: 'en',
  OAA_LEGACY_BUNDLE_LOCALE: '',
});

test('portable builds use code-unit order for keys and file paths, including distinct collator-equal names', () => {
  const a = agentSchema.parse(definition()),
    files = names.map(asset);
  const built = makeBundle(a, files);
  assert.deepEqual(
    built.files.map((f) => f.path),
    [names[0], names[2], names[1]],
  );
  assert.equal(built.digest, portable);
  assert.equal(validateBundle(built).digest, portable);
  const tied = ['\u00e9.txt', 'e\u0301.txt'].map(asset);
  const withKeys = (ks: string[]) =>
    agentSchema.parse({
      ...definition(),
      outputSchema: {
        type: 'object',
        properties: Object.fromEntries(ks.map((k) => [k, { type: 'string' }])),
      },
    });
  const first = makeBundle(withKeys(['\u00e9', 'e\u0301', '10', '2']), tied);
  const second = makeBundle(withKeys(['2', '10', 'e\u0301', '\u00e9']), [...tied].reverse());
  assert.equal(first.digest, second.digest);
  assert.deepEqual(
    first.files.map((f) => f.path),
    ['e\u0301.txt', '\u00e9.txt'],
  );
  assert.deepEqual(
    files.map((f) => f.path),
    names,
  );
});

test('reviewed legacy versions retain their exact identities and order, never the digest of a substitute', () => {
  const prior = process.env.OAA_LEGACY_BUNDLE_LOCALE;
  try {
    delete process.env.OAA_LEGACY_BUNDLE_LOCALE;
    const { digest, ...content } = legacy('sv-SE');
    if (sha(canonical(content)) !== digest)
      assert.throws(() => validateBundle({ ...content, digest }), { code: 'bundle_integrity' });
    process.env.OAA_LEGACY_BUNDLE_LOCALE = 'sv-SE';
    assert.equal(makeBundle(agentSchema.parse(definition()), names.map(asset)).digest, portable);
    for (const tag of Object.keys(old) as (keyof typeof old)[]) {
      const b = legacy(tag),
        serialized = JSON.stringify(b);
      assert.equal(JSON.stringify(validateBundle(b)), serialized);
      assert.throws(
        () => validateBundle({ ...b, agent: { ...b.agent, instructions: 'Different note' } }),
        { code: 'bundle_integrity' },
      );
      assert.throws(() => validateBundle({ ...b, files: [...b.files].reverse() }), {
        code: 'bundle_integrity',
      });
      assert.throws(
        () =>
          validateBundle({
            ...b,
            files: b.files.map((f, i) => (i ? f : { ...f, content: 'QQ==' })),
          }),
        { code: 'bundle_integrity' },
      );
    }
  } finally {
    if (prior === undefined) delete process.env.OAA_LEGACY_BUNDLE_LOCALE;
    else process.env.OAA_LEGACY_BUNDLE_LOCALE = prior;
  }
});

test('a new manifest is hashed once; equivalent historical layouts do not hash its attachments again', (t) => {
  const a = agentSchema.parse({
    id: 'agent/test',
    description: 'Fixture',
    instructions: 'Fixture',
    model: 'fixture',
    provider: 'fixture',
  });
  const f = asset('note.txt'),
    known = makeBundle(a, [f]);
  const create = crypto.createHash;
  let whole = 0;
  const spy = t.mock.method(crypto, 'createHash', (...args: Parameters<typeof create>) => {
    const hash = create(...args),
      finish = hash.digest.bind(hash);
    t.mock.method(hash, 'digest', (...params: Parameters<typeof finish>) => {
      const result = finish(...params);
      if (result === known.digest) whole++;
      return result;
    });
    return hash;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(makeBundle(a, [f]).digest, known.digest);
    assert.equal(whole, 1);
    whole = 0;
    assert.throws(() => validateBundle({ ...known, digest: '0'.repeat(64) }), {
      code: 'bundle_integrity',
    });
    assert.equal(whole, 1);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test('real CLI builds, loopback publication, pinned old versions and worker installation agree across locales', async (t) => {
  const s = await setup();
  t.after(s.cleanup);
  const p = (n: string) => path.join(s.dir, n);
  const def = p('note.json'),
    key = p('fixture.token');
  await fs.writeFile(def, JSON.stringify({ ...definition(), files: names }));
  for (const n of names) await fs.writeFile(p(n), 'Note: ' + n + '\n');
  await fs.writeFile(key, token, { mode: 0o600 });
  const url = await s.listen();
  const run = (locale: string, ...args: string[]) =>
    exec(process.execPath, [cli, ...args], { env: env(locale), timeout: 30000 });
  for (const locale of ['en_US.UTF-8', 'zh_CN.UTF-8', 'sv_SE.UTF-8']) {
    const out = p(locale + '.json');
    assert.equal(
      JSON.parse((await run(locale, 'build', def, '--out', out)).stdout).version,
      portable,
    );
    assert.equal(
      JSON.parse(
        (await run('zh_CN.UTF-8', 'publish-bundle', out, '--url', url, '--token-file', key)).stdout,
      ).version,
      portable,
    );
  }
  for (const tag of ['en-US', 'zh-CN'] as const) {
    const out = p(tag + '-old.json');
    await fs.writeFile(out, JSON.stringify(legacy(tag)));
    assert.equal(
      JSON.parse(
        (await run('en_US.UTF-8', 'publish-bundle', out, '--url', url, '--token-file', key)).stdout,
      ).version,
      old[tag].digest,
    );
    await s.runtime.install(s.store.bundle('owner', 'agent/notes', old[tag].digest));
  }
  assert.equal(s.store.bundle('owner', 'agent/notes', portable).digest, portable);
  assert.equal(
    s.store.bundle('owner', 'agent/notes', old['en-US'].digest).digest,
    old['en-US'].digest,
  );
  const compat = p('for-old-swedish-reader.json');
  assert.equal(
    JSON.parse(
      (await run('en_US.UTF-8', 'build', def, '--legacy-bundle-locale', 'sv-SE', '--out', compat))
        .stdout,
    ).version,
    old['sv-SE'].digest,
  );
  assert.deepEqual(
    JSON.parse(await fs.readFile(compat, 'utf8')).files.map((f: { path: string }) => f.path),
    old['sv-SE'].order.map((i) => names[i]),
  );
  const bad = p('bad.json');
  await assert.rejects(
    run('en_US.UTF-8', 'build', def, '--legacy-bundle-locale', 'not a locale', '--out', bad),
    (e: Error & { stderr?: string }) => !!e.stderr?.includes('invalid_bundle_locale:'),
  );
  await assert.rejects(fs.stat(bad), { code: 'ENOENT' });
  await assert.rejects(
    run(
      'en_US.UTF-8',
      'publish-bundle',
      compat,
      '--legacy-bundle-locale',
      'sv-SE',
      '--url',
      url,
      '--token-file',
      key,
    ),
    (e: Error & { stderr?: string }) => !!e.stderr?.includes('arguments:'),
  );
});

test('an existing skill projection backfills a legacy pinned version without rewriting its stored bundle', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'oaa-old-skill-digest-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const doc = '---\nname: note\ndescription: Reference\n---\nReference.\n',
    entry = 'skills/note/SKILL.md';
  const b = makeBundle(
    agentSchema.parse({
      ...definition(),
      skills: [{ name: 'note', description: 'Reference', path: entry, exportFiles: [] }],
    }),
    [{ path: entry, sha256: sha(doc), content: Buffer.from(doc).toString('base64') }],
  );
  const { digest: _, ...content } = b;
  function oldJson(v: unknown): string {
    if (v === undefined) return 'null';
    if (!v || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(oldJson).join(',') + ']';
    return (
      '{' +
      Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
        .map(([k, x]) => JSON.stringify(k) + ':' + oldJson(x))
        .join(',') +
      '}'
    );
  }
  const digest = sha(oldJson(content)),
    stored = JSON.stringify({ ...content, digest });
  new Store(dir).close();
  const db = new DatabaseSync(path.join(dir, 'state.sqlite'));
  try {
    db.prepare('INSERT INTO bundles VALUES(?,?,?,?,?)').run(digest, 'owner', b.agent.id, stored, 1);
    db.prepare('INSERT INTO agents VALUES(?,?,?)').run('owner', b.agent.id, digest);
  } finally {
    db.close();
  }
  const store = new Store(dir);
  try {
    assert.equal(
      readSkillManifest(store, {
        owner: 'owner',
        agent: b.agent.id,
        skill: 'note',
        agent_version: digest,
      }).agent_version,
      digest,
    );
    assert.equal(
      store.db.prepare('SELECT payload FROM bundles WHERE digest=?').get(digest)?.payload,
      stored,
    );
  } finally {
    store.close();
  }
  const changed = new DatabaseSync(path.join(dir, 'state.sqlite'));
  try {
    changed
      .prepare('DELETE FROM agent_skill_index WHERE owner=? AND agent_id=?')
      .run('owner', b.agent.id);
    changed.prepare('UPDATE bundles SET payload=? WHERE digest=?').run(
      JSON.stringify({
        ...content,
        agent: { ...b.agent, description: 'Changed after publication' },
        digest,
      }),
      digest,
    );
  } finally {
    changed.close();
  }
  assert.throws(() => new Store(dir), { code: 'bundle_integrity' });
});
