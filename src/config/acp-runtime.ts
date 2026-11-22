import { fileURLToPath } from 'node:url';

const bundled = (name: string) =>
  fileURLToPath(new URL('../../everything-acp/' + name, import.meta.url));
export const bundledAcpCli = bundled('cli.js');
export const bundledAcpHost = bundled('oaa-stdio.mjs');
export const isManagedAcpLaunch = (args: readonly string[]) => args[0] === bundledAcpHost;
