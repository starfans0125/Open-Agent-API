import { readFile } from 'node:fs/promises';
import { gatewaySchema } from '../../src/config/config.js';
import { createGateway } from '../../src/gateway/server.js';
import { makeBundle } from '../../src/lang/bundle.js';
import { agent } from '../helpers.js';

const config = gatewaySchema.parse(JSON.parse(await readFile(process.argv[2]!, 'utf8')));
const gateway = await createGateway(config);
gateway.store.publish(
  'owner',
  makeBundle(
    agent({
      id: 'agent/peer',
      engine: 'adapter/peer',
      model: 'default',
      instructions: '',
      tools: [],
    }),
  ),
);
process.on('message', async (message) => {
  if (message === 'close') {
    await gateway.app.close();
    process.disconnect?.();
  }
});
process.send?.({ url: await gateway.listen() });
