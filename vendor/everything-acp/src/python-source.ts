import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parse as parseIni } from 'ini';
import { parse as parseToml } from 'smol-toml';

export interface PythonSource {
  source: string;
  metadataPresent: boolean;
  entries: { name: string; reference: string }[];
  missingMappings: string[];
}

// Parse metadata as data. Never import the package or invoke its build backend.
export async function inspectPythonSource(target: string): Promise<PythonSource | undefined> {
  const path = resolve(target), name = basename(path);
  const installed = name.endsWith('.dist-info') || (name === 'entry_points.txt' && basename(resolve(path, '..')).endsWith('.dist-info'));
  const explicit = installed || name === 'pyproject.toml';
  const source = name.endsWith('.dist-info') ? join(path, 'entry_points.txt') : explicit ? path : join(path, 'pyproject.toml');
  const result: PythonSource = { source, metadataPresent: false, entries: [], missingMappings: ['prompt-input', 'output-events', 'turn-completion'] };
  let handle;
  try {
    handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return explicit ? result : undefined;
    throw e;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1_000_000) throw new Error('Python entrypoint metadata must be a regular file under 1 MB.');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length !== stat.size) throw new Error('Python entrypoint metadata changed during inspection.');
    const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
    result.metadataPresent = true;
    const section: unknown = installed ? parseIni(body).console_scripts : (parseToml(body).project as { scripts?: unknown } | undefined)?.scripts;
    if (section !== undefined) {
      if (!section || typeof section !== 'object' || Array.isArray(section)) throw new Error('Python scripts must be a mapping.');
      for (const [name, reference] of Object.entries(section)) {
        if (typeof reference !== 'string' || !reference.trim()) throw new Error('Invalid Python script reference.');
        result.entries.push({ name, reference });
      }
    }
    result.entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    return result;
  } finally { await handle.close(); }
}
