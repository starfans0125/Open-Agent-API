import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const { registryRecord }: { registryRecord(manifest: unknown, digest: string): unknown } =
  await import(pathToFileURL(path.resolve('scripts/mcpb-registry.mjs')).href);
const manifest = {
  name: 'open-agent-api-mcp',
  version: '0.0.64',
  server: {
    type: 'node',
    entry_point: 'server/index.mjs',
    mcp_config: {
      command: 'node',
      args: [
        '${__dirname}/server/index.mjs',
        '${user_config.gateway_url}',
        '${user_config.token_file}',
      ],
    },
  },
  user_config: {
    gateway_url: { type: 'string', required: true },
    token_file: { type: 'file', required: true },
  },
};
const digest = 'd1be25b2cc41628ff33c0fabf3ac1be8edcf2a23cebe4dee7a87202b5e8be3a2';

test('the MCPB Registry record describes installer inputs without duplicating launch settings', () => {
  const record = JSON.parse(readFileSync('integrations/mcpb/server.json', 'utf8'));
  assert.deepEqual(registryRecord(manifest, digest), record);
  assert.match(record.description, /gateway URL and scoped token file/);
  assert.ok(record.description.length <= 100);
  assert.equal('packageArguments' in record.packages[0], false);
  assert.equal('environmentVariables' in record.packages[0], false);
});

test('MCPB metadata generation refuses credential defaults, optional inputs and launch drift', () => {
  const forEachChange = [
    (value: typeof manifest) => {
      Object.assign(value.user_config.token_file, { default: 'sensitive-fixture' });
    },
    (value: typeof manifest) => {
      value.user_config.token_file.required = false;
    },
    (value: typeof manifest) => {
      value.user_config.token_file.type = 'string';
    },
    (value: typeof manifest) => {
      value.server.mcp_config.args.reverse();
    },
    (value: typeof manifest) => {
      Object.assign(value.server.mcp_config, { env: { CREDENTIAL: 'sensitive-fixture' } });
    },
  ];
  for (const change of forEachChange) {
    const changed = structuredClone(manifest);
    change(changed);
    assert.throws(
      () => registryRecord(changed, digest),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /sensitive-fixture/);
        return true;
      },
    );
  }
  assert.throws(() => registryRecord(manifest, 'unverified'), /Invalid MCPB digest/);
});
