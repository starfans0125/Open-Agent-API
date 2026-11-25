import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const project = 'https://github.com/jiangxingfan1-coder/Open-Agent-API';
const bundleName = 'open-agent-api-mcp';
const publisher = 'io.modelcontextprotocol.registry/publisher-provided';
const maxBundleBytes = 32 * 1024 * 1024;

export function registryRecord(manifest, sha256) {
  const { version, name, server, user_config: config } = manifest;
  assert.ok(name === bundleName, 'Unexpected MCPB name.');
  assert.ok(
    typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(version),
    'Invalid MCPB version.',
  );
  assert.ok(typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256), 'Invalid MCPB digest.');
  assert.ok(
    server?.type === 'node' &&
      server.entry_point === 'server/index.mjs' &&
      server.mcp_config?.command === 'node',
    'Unexpected MCPB launcher.',
  );
  assert.ok(
    Object.keys(server.mcp_config.env ?? {}).length === 0,
    'The MCPB contract no longer uses only arguments.',
  );

  const inputs = [
    { name: 'gateway_url', type: 'string' },
    { name: 'token_file', type: 'file' },
  ];
  assert.ok(Object.keys(config ?? {}).length === inputs.length, 'Unexpected MCPB inputs.');
  for (const input of inputs) {
    assert.ok(config[input.name]?.type === input.type, `Unexpected MCPB input type: ${input.name}`);
    assert.ok(config[input.name]?.required === true, `Missing required MCPB input: ${input.name}`);
  }
  assert.ok(
    config.token_file.default === undefined,
    'The token path must be supplied by the user.',
  );
  const expected = [
    '${__dirname}/server/index.mjs',
    ...inputs.map((input) => `\${user_config.${input.name}}`),
  ];
  const args = server.mcp_config.args;
  assert.ok(
    Array.isArray(args) &&
      args.length === expected.length &&
      expected.every((arg, i) => arg === args[i]),
    'Unexpected MCPB launch argument order or source.',
  );

  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: `io.github.jiangxingfan1-coder/${bundleName}`,
    description:
      'Connect MCP clients to Open Agent API. Requires a self-hosted gateway URL and scoped token file.',
    title: 'Open Agent API',
    repository: { url: project, source: 'github' },
    websiteUrl: `${project}/blob/main/integrations/mcpb/README.md`,
    version,
    packages: [
      {
        registryType: 'mcpb',
        identifier: `${project}/releases/download/mcp-open-agent-api-v${version}/${bundleName}-${version}.mcpb`,
        fileSha256: sha256,
        transport: { type: 'stdio' },
      },
    ],
    _meta: { [publisher]: { setup: { kind: 'mcpb-user-config', requiredInputs: inputs } } },
  };
}

function fromBundle(file) {
  const stat = statSync(file);
  if (!stat.isFile() || stat.size < 1 || stat.size > maxBundleBytes)
    throw new Error('Expected a regular MCPB file no larger than 32 MiB.');
  const bytes = readFileSync(file);
  // Read the manifest and hash the same snapshot; never extract or execute the entry point.
  const dir = mkdtempSync(path.join(tmpdir(), 'oaa-mcpb-registry-'));
  try {
    const snapshot = path.join(dir, 'bundle.mcpb');
    writeFileSync(snapshot, bytes, { mode: 0o600 });
    let manifest;
    try {
      manifest = JSON.parse(
        execFileSync('unzip', ['-p', snapshot, 'manifest.json'], {
          encoding: 'utf8',
          timeout: 10_000,
          maxBuffer: 128 * 1024,
        }),
      );
    } catch {
      throw new Error(
        'Cannot read MCPB manifest.json. Check the bundle and local unzip installation.',
      );
    }
    return registryRecord(manifest, createHash('sha256').update(bytes).digest('hex'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 3)
    throw new Error('Usage: node scripts/mcpb-registry.mjs RELEASE.mcpb');
  process.stdout.write(JSON.stringify(fromBundle(process.argv[2]), null, 2) + '\n');
}
