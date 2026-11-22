import { createRequire } from 'node:module';
import { chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// node-pty 1.1.0's packaged Unix helper may lose its executable bit on installation.
if (process.platform !== 'win32') {
  const require = createRequire(import.meta.url);
  let root;
  try { root = dirname(require.resolve('node-pty/package.json')); } catch { /* Optional dependency. */ }
  if (root) {
    for (const path of [join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'), join(root, 'build', 'Release', 'spawn-helper')]) {
      await chmod(path, 0o755).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
}
