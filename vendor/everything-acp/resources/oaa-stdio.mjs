// OAA owns the launch descriptor; the upstream server owns the ACP protocol.
import { inspectManagedRecipe } from './oaa-managed.mjs';
import { serve } from './server.js';

const args = process.argv.slice(2);
try {
  if ((args.length !== 2 && args.length !== 3) || !args[1]) throw Error('Invalid managed launch.');
  const { manifest } = await inspectManagedRecipe(...args);
  await serve(manifest);
} catch {
  process.stderr.write(
    'The ACP wrapper could not start. Check the pinned recipe, package record, local dependencies and permissions.\n',
  );
  process.exitCode = 1;
}
