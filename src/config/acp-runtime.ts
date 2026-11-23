import { fileURLToPath } from 'node:url';

const bundled = (name: string) =>
  fileURLToPath(new URL('../../everything-acp/' + name, import.meta.url));
export const bundledAcpCli = bundled('cli.js');
export const bundledAcpHost = bundled('oaa-stdio.mjs');
export const isManagedAcpLaunch = (args: readonly string[]) => args[0] === bundledAcpHost;

type Scope = 'package' | 'descriptor';
type Inspector = (
  file: string,
  recipe?: string,
  record?: string,
  scope?: Scope,
) => Promise<{ digest: string }>;
export async function inspectBundledRecipe(
  file: string,
  recipe?: string,
  record?: string,
  scope: Scope = 'package',
) {
  // Import from the installed converter, never from a wrapper selected for registration.
  const { inspectManagedRecipe }: { inspectManagedRecipe: Inspector } = await import(
    new URL('../../everything-acp/oaa-managed.mjs', import.meta.url).href
  );
  return inspectManagedRecipe(file, recipe, record, scope);
}
