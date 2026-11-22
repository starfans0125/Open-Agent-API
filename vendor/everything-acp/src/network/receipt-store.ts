import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { RECEIPT_LIMIT, receiptStatus, type ReceiptJournal } from './receipts.js';

const name = 'receipts.sqlite3', applicationId = 0x45414352; // EACR
const openStores = new Set<string>();
const privateToOwner = (info: Stats) => info.uid === process.getuid?.() && (info.mode & 0o077) === 0;

export async function openReceiptStore(directory: string, nodeId: string, adapter: string, workspace: string): Promise<ReceiptJournal> {
  if (!directory.trim() || process.platform === 'win32') throw new Error('Persistent receipts require a private local POSIX directory.');
  const { DatabaseSync } = await import('node:sqlite').catch(() => {
    throw new Error('Persistent receipts require built-in node:sqlite. Use Node 22.13+ or omit --receipt-store.');
  });
  const requested = resolve(directory);
  await mkdir(requested, { recursive: true, mode: 0o700 });
  const info = await lstat(requested);
  if (!info.isDirectory() || !privateToOwner(info)) throw new Error('Use a dedicated, owner-only receipt directory (0700), not a symlink.');
  const dir = await realpath(requested), path = join(dir, name);
  if (openStores.has(dir)) throw new Error('Receipt store is already in use by another host.');
  openStores.add(dir);
  let db: DatabaseSync | undefined;
  const close = () => {
    try { db?.close(); } finally { db = undefined; openStores.delete(dir); }
  };
  try {
    const files = await readdir(dir), fresh = files.length === 0;
    if (!fresh && (!files.includes(name) || files.some(file => ![name, name + '-journal'].includes(file))))
      throw new Error('Expected an empty directory or an existing EverythingACP receipt store; no files were replaced.');
    if (fresh) { const created = await open(path, 'wx', 0o600); await created.close(); }
    else {
      for (const file of files) {
        const meta = await lstat(join(dir, file));
        if (!meta.isFile() || meta.nlink !== 1 || !privateToOwner(meta)) throw new Error('Receipt store files must be owner-only, regular and not linked.');
      }
      // Reject unrelated databases before letting SQLite recover or write anything.
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const header = Buffer.alloc(72);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        if (bytesRead !== header.length || header.readUInt32BE(68) !== applicationId) throw new Error('Unrecognized receipt database; it was not replaced.');
      } finally { await handle.close(); }
    }
    const owner = createHash('sha256').update(JSON.stringify([nodeId, adapter, workspace])).digest('hex');
    db = new DatabaseSync(path);
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; BEGIN EXCLUSIVE');
    if (fresh) {
      db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=1;
        CREATE TABLE owner (identity TEXT NOT NULL) STRICT;
        CREATE TABLE receipts (id TEXT PRIMARY KEY, status TEXT NOT NULL, expires INTEGER NOT NULL) STRICT`);
      db.prepare('INSERT INTO owner VALUES (?)').run(owner);
    } else if (db.prepare('PRAGMA user_version').get()?.user_version !== 1 || db.prepare('SELECT identity FROM owner').get()?.identity !== owner) {
      throw new Error('Receipt store version or node/workspace identity does not match. Use the original host configuration or a new directory.');
    }
    const prune = db.prepare('DELETE FROM receipts WHERE expires <= ?');
    prune.run(Date.now());
    const rows = db.prepare('SELECT id, status, expires FROM receipts LIMIT ?').all(RECEIPT_LIMIT + 1);
    if (rows.length > RECEIPT_LIMIT) throw new Error('Receipt store exceeds the supported capacity.');
    const restored = rows.map(row => {
      const status = receiptStatus.parse(JSON.parse(String(row.status)));
      if (status.id !== row.id || !['not_started', 'completed', 'stopped', 'failed', 'unknown'].includes(status.state) ||
        (status.state === 'completed' && (!status.received || !status.dispatched || status.stopReason !== 'end_turn')) ||
        typeof row.expires !== 'number' || !Number.isSafeInteger(row.expires)) throw new Error('Invalid saved receipt.');
      return { ...status, expires: row.expires };
    });
    const save = db.prepare('INSERT INTO receipts VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, expires=excluded.expires');
    db.exec('COMMIT');
    return { restored, close, write({ expires, ...status }, removeExpired) {
      if (removeExpired) prune.run(Date.now());
      save.run(status.id, JSON.stringify(status), expires);
    } };
  } catch (error) {
    close();
    if ((error as { errcode?: number })?.errcode === 5) throw new Error('Receipt store is in use by another host.');
    throw error;
  }
}
