import path from 'node:path';
import { readCallerKey } from '../../src/client/caller-key.js';
import { GatewayClient } from '../../src/client/client.js';
import { serveMcp } from '../../src/client/mcp.js';
import { validateEndpoint } from '../../src/config/config.js';

async function main(): Promise<void> {
  const [gateway, tokenFile] = process.argv.slice(2);
  if (process.argv.length !== 4 || !gateway || !tokenFile || !path.isAbsolute(tokenFile)) {
    process.stderr.write(
      'Open Agent API: Set the gateway origin and select an absolute token-file path.\n',
    );
    process.exitCode = 1;
    return;
  }
  let origin: string;
  try {
    const endpoint = new URL(gateway);
    validateEndpoint(endpoint.href);
    if (endpoint.pathname !== '/' || endpoint.search || endpoint.hash) throw new Error();
    origin = endpoint.origin;
  } catch {
    process.stderr.write(
      'Open Agent API: Use an HTTPS gateway origin or loopback HTTP, without a path or credentials.\n',
    );
    process.exitCode = 1;
    return;
  }
  const key = await readCallerKey(tokenFile).catch(() => undefined);
  if (!key) {
    process.stderr.write(
      'Open Agent API: Select a readable file containing one scoped gateway key.\n',
    );
    process.exitCode = 1;
    return;
  }
  await serveMcp(new GatewayClient(origin, key.text.trim()));
}

void main().catch(() => {
  process.stderr.write('Open Agent API: Could not start the MCP bridge.\n');
  process.exitCode = 1;
});
