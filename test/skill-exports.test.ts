import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { makeBundle } from '../src/lang/bundle.js';
import { createMcpBridge } from '../src/client/mcp.js';
import { GatewayClient } from '../src/client/client.js';
import { sha } from '../src/core/util.js';
import { agent, principal, secondToken, setup } from './helpers.js';

const agentId = 'agent/skill-fixture';
const name = 'skill-fixture';
const doc = (body: string) => `---\nname: ${name}\ndescription: Example.\n---\n${body}\n`;
const sourcePath = `skills/${name}/SKILL.md`;
const attachment = 'references/sample.bin';
const binary = Buffer.from([0, 32, 128, 255]);
const file = (path: string, data: string | Buffer) => ({
  path,
  content: Buffer.from(data).toString('base64'),
  sha256: sha(data),
});
const declaration = { name, description: 'Example.', path: sourcePath };
function bundle(body: string, exportFiles?: string[]) {
  return makeBundle(
    agent({
      id: agentId,
      skills: [{ ...declaration, ...(exportFiles === undefined ? {} : { exportFiles }) }],
    }),
    [
      file(sourcePath, doc(body)),
      file(`skills/${name}/${attachment}`, binary),
      file(`skills/${name}/internal.md`, 'Not exported.'),
    ],
  );
}
const endpoint = (version?: string, file?: string) =>
  `/v1/catalog/skill${file === undefined ? '' : '/content'}?${new URLSearchParams({
    agent: agentId,
    skill: name,
    ...(version === undefined ? {} : { agent_version: version }),
    ...(file === undefined ? {} : { file }),
  })}`;

test('skill export declarations reject unexpected files and malformed entry points', () => {
  assert.throws(() => bundle('Example', ['../internal.md']), /portable relative/);
  assert.throws(() => bundle('Example', ['SKILL.md']), { code: 'invalid_skill' });
  assert.throws(() => bundle('Example', [attachment, attachment]), { code: 'invalid_skill' });
  assert.throws(() => bundle('Example', ['not-in-the-bundle.md']), { code: 'missing_skill' });
  assert.throws(() => bundle('x'.repeat(512 * 1024), []), { code: 'invalid_skill' });
  for (const data of [
    doc('text').replace(name, 'different-name'),
    doc('text').replace('description: Example.', 'description: ""'),
    Buffer.concat([Buffer.from(doc('text')), Buffer.from([255])]),
  ]) {
    assert.throws(
      () =>
        makeBundle(agent({ id: agentId, skills: [{ ...declaration, exportFiles: [] }] }), [
          file(sourcePath, data),
        ]),
      { code: 'invalid_skill' },
    );
  }
});

test('gateway skill exports require explicit files, the current version, and scoped access', async () => {
  const s = await setup();
  const publish = async (b: ReturnType<typeof bundle>) =>
    assert.equal((await s.request('POST', '/v1/agents/publish', b)).statusCode, 200);
  try {
    const internal = bundle('Private default.');
    await publish(internal);
    assert.equal((await s.request('GET', endpoint())).json().error.code, 'skill_export_not_found');

    const first = bundle('First version.', [attachment]);
    await publish(first);
    const readable = String(
      s.auth.create(principal, 'skill-reader', [agentId], ['read', 'files']).token,
    );
    const metadataOnly = String(
      s.auth.create(principal, 'metadata-only', [agentId], ['read']).token,
    );
    const filesOnly = String(s.auth.create(principal, 'files-only', [agentId], ['files']).token);
    const otherAgent = String(
      s.auth.create(principal, 'ungranted-agent', ['agent/other'], ['read', 'files']).token,
    );
    const list = await s.request('GET', endpoint(), undefined, readable);
    assert.equal(list.statusCode, 200);
    assert.equal(list.headers['cache-control'], 'private, no-store');
    assert.deepEqual(list.json(), {
      agent: agentId,
      agent_version: first.digest,
      skill: name,
      files: [
        {
          path: 'SKILL.md',
          bytes: Buffer.byteLength(doc('First version.')),
          sha256: sha(doc('First version.')),
        },
        { path: attachment, bytes: binary.length, sha256: sha(binary) },
      ],
    });
    const content = endpoint(first.digest, attachment);
    const fetched = await s.request('GET', content, undefined, readable);
    assert.deepEqual(fetched.rawPayload, binary);
    assert.equal(fetched.headers['cache-control'], 'private, no-store');
    for (const key of [metadataOnly, filesOnly, otherAgent]) {
      assert.equal((await s.request('GET', endpoint(), undefined, key)).statusCode, 403);
      assert.equal((await s.request('GET', content, undefined, key)).statusCode, 403);
    }
    assert.equal((await s.request('GET', content, undefined, secondToken)).statusCode, 404);
    assert.equal((await s.request('GET', endpoint(undefined, attachment))).statusCode, 400);
    assert.equal(
      (await s.request('GET', endpoint(first.digest, '../internal.md'))).statusCode,
      400,
    );
    assert.equal((await s.request('GET', endpoint(first.digest, 'internal.md'))).statusCode, 404);
    const metadata = await s.request(
      'GET',
      `/v1/catalog/agent/content?${new URLSearchParams({ agent: agentId, agent_version: first.digest })}`,
    );
    assert.deepEqual(metadata.json().skills, [declaration]);

    const second = bundle('Changed version.', []);
    await publish(second);
    assert.equal((await s.request('GET', endpoint(first.digest))).statusCode, 404);
    assert.equal((await s.request('GET', content)).statusCode, 404);
    assert.equal((await s.request('GET', endpoint(second.digest, attachment))).statusCode, 404);
    assert.equal(
      (await s.request('GET', endpoint(second.digest, 'SKILL.md'))).body,
      doc('Changed version.'),
    );
    await publish(internal);
    assert.equal((await s.request('GET', endpoint(second.digest, 'SKILL.md'))).statusCode, 404);
    assert.equal(s.driver.calls, 0);
  } finally {
    await s.cleanup();
  }
});

test('MCP skill resources preserve exact bytes and recheck authorization on every read', async () => {
  const s = await setup();
  const mcp = new Client({ name: 'skill-export-fixture', version: '1.0.0' });
  const key = s.auth.create(principal, 'mcp-skill-reader', [agentId], ['read', 'files']);
  let bridge: ReturnType<typeof createMcpBridge> | undefined;
  try {
    const first = bundle('First version.', [attachment]);
    s.store.publish('owner', first);
    bridge = createMcpBridge(new GatewayClient(await s.listen(), String(key.token)));
    const [server, client] = InMemoryTransport.createLinkedPair();
    await bridge.connect(server);
    await mcp.connect(client);
    const inspect = async () => {
      const result = CallToolResultSchema.parse(
        await mcp.callTool({
          name: 'oaa_inspect_skill',
          arguments: { agent: agentId, skill: name },
        }),
      );
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.content.filter((part) => part.type === 'resource_link');
    };
    const [instruction, extra] = await inspect();
    assert.ok(instruction && extra);
    const contents = (await mcp.readResource({ uri: instruction.uri })).contents[0]!;
    assert.ok('text' in contents);
    assert.equal(contents.text, doc('First version.'));
    const binaryResource = (await mcp.readResource({ uri: extra.uri })).contents[0]!;
    assert.ok('blob' in binaryResource);
    assert.deepEqual(Buffer.from(binaryResource.blob, 'base64'), binary);
    await assert.rejects(mcp.readResource({ uri: extra.uri.replace('%2Fsample', '%252Fsample') }));
    await assert.rejects(mcp.readResource({ uri: instruction.uri + '?latest=1' }));
    assert.ok(!mcp.getServerCapabilities()?.experimental?.['io.modelcontextprotocol/skills']);

    s.store.publish('owner', bundle('Changed version.', [attachment]));
    await assert.rejects(mcp.readResource({ uri: instruction.uri }), /not found|不存在/i);
    const [changed] = await inspect();
    assert.ok(changed && changed.uri !== instruction.uri);
    s.auth.revoke(principal, String(key.id));
    await assert.rejects(mcp.readResource({ uri: changed.uri }));
    assert.equal(s.store.allRuns().length, 0);
    assert.equal(s.driver.calls, 0);
  } finally {
    await mcp.close();
    await bridge?.close();
    await s.cleanup();
  }
});
