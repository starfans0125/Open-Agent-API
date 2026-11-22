// Open Agent API's stdio entry. Protocol output is reserved for the upstream ACP server.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { manifestAt } from './manifest.js';
import { serve } from './server.js';

const [file, digest] = process.argv.slice(2),
  limit = 1024 * 1024;
try {
  if (!file || !isAbsolute(file) || !/^[a-f0-9]{64}$/.test(digest ?? '')) throw new Error();
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  let manifest;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error();
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const r = await handle.read(buffer, size, buffer.length - size, size);
      if (!r.bytesRead) break;
      size += r.bytesRead;
    }
    if (size !== stat.size) throw new Error();
    const bytes = buffer.subarray(0, size);
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error();
    manifest = manifestAt(JSON.parse(bytes.toString('utf8')), file);
    if (manifest.status !== 'ready') throw new Error();
  } finally {
    await handle.close();
  }
  await serve(manifest);
} catch {
  process.stderr.write(
    'The ACP wrapper could not start. Check the pinned recipe, local dependencies and permissions.\n',
  );
  process.exitCode = 1;
}
