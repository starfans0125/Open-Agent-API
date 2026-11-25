import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client as ModernClient } from '@modelcontextprotocol/client';
import { StdioClientTransport as ModernTransport } from '@modelcontextprotocol/client/stdio';
import { makeBundle } from '../src/lang/bundle.js';
import { agent, setup } from './helpers.js';

const bundle = process.env.OAA_TEST_MCPB;
const skip = bundle
  ? false
  : 'Set OAA_TEST_MCPB to a locally built MCP Bundle to run the packaging smoke test.';

for (const modern of [false, true])
  test(
    `the extracted MCPB enforces the reader grant on ${modern ? '2026-07-28' : 'legacy MCP'}`,
    { skip },
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'oaa-mcpb-client-'));
      const identity = { name: 'mcpb-smoke', version: '1.0.0' };
      const client = modern
        ? new ModernClient(identity, { versionNegotiation: { mode: 'auto' } })
        : new Client(identity);
      const tokenEnv = 'OAA_MCPB_TEST_READER';
      const previous = process.env[tokenEnv];
      const token = 'disposable-mcpb-reader-fixture';
      process.env[tokenEnv] = token;
      let s: Awaited<ReturnType<typeof setup>> | undefined;
      try {
        const file = path.resolve(bundle!);
        const read = (member: string) =>
          execFileSync('unzip', ['-p', file, member], {
            timeout: 10_000,
            maxBuffer: 32 * 1024 * 1024,
          });
        const manifest = JSON.parse(read('manifest.json').toString('utf8'));
        assert.equal(manifest.server.entry_point, 'server/index.mjs');
        assert.deepEqual(manifest.server.mcp_config.args, [
          '${__dirname}/server/index.mjs',
          '${user_config.gateway_url}',
          '${user_config.token_file}',
        ]);
        assert.equal(manifest.user_config.token_file.type, 'file');
        assert.equal(manifest.user_config.token_file.required, true);
        const launcher = path.join(dir, 'index.mjs');
        await writeFile(launcher, read('server/index.mjs'), { flag: 'wx' });

        s = await setup(undefined, {
          keys: [
            {
              name: 'reader',
              owner: 'owner',
              scopes: ['read'],
              agents: ['agent/visible'],
              tokenEnv,
            },
          ],
        });
        for (const id of ['agent/visible', 'agent/hidden'])
          s.store.publish('owner', makeBundle(agent({ id })));
        const url = await s.listen();
        const tokenFile = path.join(dir, 'reader token.txt');

        const missing = spawnSync(process.execPath, [launcher, url, tokenFile], {
          cwd: dir,
          encoding: 'utf8',
          timeout: 5_000,
        });
        assert.equal(missing.status, 1);
        assert.equal(missing.stdout, '');
        assert.match(missing.stderr, /Select a readable file/);
        assert.ok(!missing.stderr.includes(tokenFile));

        await writeFile(tokenFile, token, { flag: 'wx', mode: 0o600 });
        const launch = { command: process.execPath, args: [launcher, url, tokenFile], cwd: dir };
        if (client instanceof ModernClient) {
          await client.connect(new ModernTransport(launch), { timeout: 5_000 });
          assert.equal(client.getProtocolEra(), 'modern');
          assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
        } else await client.connect(new StdioClientTransport(launch), { timeout: 5_000 });
        const call = async (name: string, args: Record<string, string>) => {
          const request = { name, arguments: args };
          const options = { timeout: 5_000 };
          if (client instanceof ModernClient)
            return CallToolResultSchema.parse(await client.callTool(request, options));
          return CallToolResultSchema.parse(await client.callTool(request, undefined, options));
        };
        const discovered = await call('oaa_list_agents', {});
        assert.equal(discovered.isError, undefined);
        assert.deepEqual(
          (discovered.structuredContent?.data as { id: string }[]).map((row) => row.id),
          ['agent/visible'],
        );

        const denied = await call('oaa_invoke', {
          agent: 'agent/visible',
          input: 'Smoke test must be rejected.',
        });
        assert.equal(denied.isError, true);
        assert.equal(denied.content[0]?.type, 'text');
        assert.equal(JSON.parse(denied.content[0].text).error.code, 'scope_denied');
        assert.equal(s.store.allRuns().length, 0);
        assert.equal(s.driver.calls, 0);
      } finally {
        try {
          await client.close();
        } finally {
          if (previous === undefined) delete process.env[tokenEnv];
          else process.env[tokenEnv] = previous;
          try {
            await s?.cleanup();
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        }
      }
    },
  );
