import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { makeBundle } from '../src/lang/bundle.js';
import { sha } from '../src/core/util.js';
import { agent, setup, token } from './helpers.js';

test('the CLI stdio bridge serves a 2026-07-28 client without advertising Skills', async () => {
  const s = await setup();
  const client = new Client(
    { name: 'modern-mcp-fixture', version: '1.0.0' },
    {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
    },
  );
  const deadline = { timeout: 5_000 };
  try {
    const skillText = '---\nname: fixture\ndescription: Protocol fixture.\n---\nRead only.\n';
    const skillPath = 'skills/fixture/SKILL.md';
    s.store.publish(
      'owner',
      makeBundle(
        agent({
          id: 'agent/protocol-fixture',
          skills: [{ name: 'fixture', description: 'Fixture.', path: skillPath, exportFiles: [] }],
        }),
        [
          {
            path: skillPath,
            content: Buffer.from(skillText).toString('base64'),
            sha256: sha(skillText),
          },
        ],
      ),
    );
    const url = await s.listen();
    const tokenFile = path.join(s.dir, 'fixture.token');
    await writeFile(tokenFile, token, { mode: 0o600, flag: 'wx' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.resolve('dist/src/cli.js'), 'mcp', '--url', url, '--token-file', tokenFile],
      }),
      deadline,
    );
    assert.equal(client.getProtocolEra(), 'modern');
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
    assert.ok(!client.getServerCapabilities()?.extensions?.['io.modelcontextprotocol/skills']);
    const tools = await client.listTools({}, deadline);
    assert.ok(tools.tools.some((tool) => tool.name === 'oaa_invoke'));
    const resource = await client.readResource({ uri: 'oaa://protocol' }, deadline);
    const first = resource.contents[0];
    assert.ok(first && 'text' in first);
    assert.equal(JSON.parse(first.text).protocol, 'oaa/1');
    assert.equal(resource.cacheScope, 'private');
    assert.equal(resource.ttlMs, 0);

    const skill = await client.callTool(
      {
        name: 'oaa_inspect_skill',
        arguments: { agent: 'agent/protocol-fixture', skill: 'fixture' },
      },
      deadline,
    );
    const link = skill.content?.find((part) => part.type === 'resource_link');
    assert.ok(link && link.type === 'resource_link');
    const selected = await client.readResource({ uri: link.uri }, deadline);
    assert.equal(selected.cacheScope, 'private');
    assert.equal(selected.ttlMs, 0);
    const exported = selected.contents[0];
    assert.ok(exported && 'text' in exported);
    assert.equal(exported.text, skillText);
    assert.equal(s.store.allRuns().length, 0);

    const invoke = await client.callTool(
      {
        name: 'oaa_invoke',
        arguments: {
          agent: 'agent/protocol-fixture',
          input: 'Give a fixture response.',
          idempotency_key: 'modern-fixture',
        },
      },
      deadline,
    );
    assert.ok(!invoke.isError);
    const id = (invoke.structuredContent as { id?: unknown } | undefined)?.id;
    assert.equal(typeof id, 'string');
    const done = await client.callTool(
      { name: 'oaa_wait_run', arguments: { response_id: id } },
      deadline,
    );
    assert.equal((done.structuredContent as { status?: unknown } | undefined)?.status, 'completed');
    assert.equal(s.store.allRuns().length, 1);
    assert.equal(s.driver.calls, 1);
  } finally {
    try {
      await client.close();
    } finally {
      await s.cleanup();
    }
  }
});
