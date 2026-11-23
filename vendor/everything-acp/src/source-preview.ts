import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { join } from 'node:path';

const previewBytes = 12_000;
interface FilePreview {
  name: string;
  status: 'complete' | 'truncated' | 'skipped';
  bytesRead: number;
  reason?: 'symlink' | 'not_regular' | 'changed' | 'unreadable' | 'invalid_utf8';
}
export interface SourcePreview {
  entries: string[];
  directoryEntriesRead: number;
  directoryComplete: boolean;
  files: FilePreview[];
}

async function excerpt(directory: string, name: string): Promise<{ file:FilePreview; text?:string } | undefined> {
  const path = join(directory,name);
  let bytesRead = 0;
  const skip = (reason: NonNullable<FilePreview['reason']>): {file:FilePreview} => ({file:{name,status:'skipped',reason,bytesRead}});
  try {
    const leaf = await lstat(path);
    if (leaf.isSymbolicLink()) return skip('symlink');
    if (!leaf.isFile()) return skip('not_regular');
    const handle = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.dev !== leaf.dev || info.ino !== leaf.ino) return skip('changed');
      const buffer = Buffer.allocUnsafe(previewBytes+1);
      while (bytesRead < buffer.length) {
        const read = await handle.read(buffer,bytesRead,buffer.length-bytesRead,null);
        if (!read.bytesRead) break;
        bytesRead += read.bytesRead;
      }
      const truncated = bytesRead > previewBytes;
      try {
        // A valid code point may straddle the preview boundary. Do not invent a replacement.
        const text = new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,Math.min(bytesRead,previewBytes)),{stream:truncated});
        return {file:{name,status:truncated ? 'truncated' : 'complete',bytesRead},text};
      } catch { return skip('invalid_utf8'); }
    } finally { await handle.close(); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    return skip(code === 'ELOOP' ? 'symlink' : 'unreadable');
  }
}

export async function previewSource(directory: string): Promise<{sourcePreview:SourcePreview; evidence:string[]}> {
  const entries: string[] = [];
  let directoryEntriesRead = 0, directoryComplete = true;
  for await (const entry of await opendir(directory)) {
    if (++directoryEntriesRead > 256) { directoryComplete = false; break; }
    if (entry.name.startsWith('.')) continue;
    if (entries.length === 100) { directoryComplete = false; break; }
    entries.push(entry.name);
  }
  entries.sort();
  const evidence = [`Top-level entries${directoryComplete ? '' : ' (partial sample)'}: ${entries.join(', ')}`];
  const files: FilePreview[] = [];
  for (const name of ['package.json','Cargo.toml','README.md']) {
    const result = await excerpt(directory,name);
    if (!result) continue;
    files.push(result.file);
    if (result.text) evidence.push(`${name}:\n${result.text}`);
    if (result.file.status === 'truncated') evidence.push(`${name}: preview limited to ${previewBytes} UTF-8 bytes.`);
    if (result.file.reason) evidence.push(`${name}: preview skipped (${result.file.reason}).`);
  }
  return {sourcePreview:{entries,directoryEntriesRead,directoryComplete,files},evidence};
}
