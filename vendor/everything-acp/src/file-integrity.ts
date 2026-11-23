import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';

async function readRegular<T>(path: string, read: (handle: FileHandle, size: number, executable: boolean) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const leaf = await lstat(path);
  if (!leaf.isFile()) throw new Error('Expected a regular, non-linked file.');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    signal?.throwIfAborted();
    if (!before.isFile() || before.ino !== leaf.ino || before.dev !== leaf.dev || !Number.isSafeInteger(before.size)) throw new Error('File changed before inspection.');
    const result = await read(handle, before.size, Boolean(before.mode & 0o111));
    const after = await handle.stat();
    signal?.throwIfAborted();
    if (after.size !== before.size || after.ctimeMs !== before.ctimeMs) throw new Error('File changed during inspection.');
    return result;
  } finally { await handle.close(); }
}

async function consume(handle: FileHandle, buffer: Buffer, expected: number, update: (chunk: Buffer) => void | Promise<void>, signal?: AbortSignal) {
  let total = 0;
  while (total < expected) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, expected-total), null);
    signal?.throwIfAborted();
    if (!bytesRead) throw new Error('File ended during inspection.');
    const pending = update(buffer.subarray(0,bytesRead)); if (pending) await pending;
    total += bytesRead;
  }
}

/** Copy into private staging; the caller publishes only after this check succeeds. */
export function copyRecordedFile(path: string, target: FileHandle, expected: {bytes:number; sha256:string}) {
  return readRegular(path, async (handle,size) => {
    if (size !== expected.bytes) throw new Error('Recorded file size does not match.');
    const hash = createHash('sha256');
    await consume(handle,Buffer.allocUnsafe(Math.min(size,65536)),size,async chunk => {
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const {bytesWritten} = await target.write(chunk,offset,chunk.length-offset,null);
        if (!bytesWritten) throw new Error('Could not copy the recorded file.');
        offset += bytesWritten;
      }
    });
    if (hash.digest('hex') !== expected.sha256) throw new Error('Recorded file SHA-256 does not match.');
  });
}

export function fingerprintFile(path: string, signal?: AbortSignal) {
  return readRegular(path, async (handle,size,executable) => {
    const hash = createHash('sha256');
    await consume(handle, Buffer.allocUnsafe(Math.min(size,65536)), size, chunk => { hash.update(chunk); }, signal);
    return { sha256:hash.digest('hex'), executable };
  },signal);
}

export function readRegularBytes(path: string, limit: number, signal?: AbortSignal): Promise<Buffer> {
  return readRegular(path, async (handle,size) => {
    if (size > limit) throw new Error('File exceeds the inspection limit.');
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, Math.min(65536,size-offset), null);
      if (!bytesRead) throw new Error('File ended during inspection.');
      offset += bytesRead;
    }
    return bytes;
  },signal);
}

export function decodeJson(bytes: Buffer): unknown {
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
  catch { throw new Error('Expected a UTF-8 JSON document.'); }
}

export async function readRegularJson(path: string, limit: number, signal?: AbortSignal): Promise<unknown> {
  return decodeJson(await readRegularBytes(path,limit,signal));
}
