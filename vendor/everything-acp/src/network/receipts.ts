import { createHash, randomUUID } from 'node:crypto';
import type { StopReason } from '@agentclientprotocol/sdk';
import { z } from 'zod';
import { AdapterError } from '../types.js';

export const RECEIPT_KEY = 'everythingacp.taskReceipt';
export const RETENTION_SECONDS = 3600;
export const RECEIPT_LIMIT = 1024;
const retentionMs = RETENTION_SECONDS * 1000;
const states = ['reserved', 'received', 'running', 'not_started', 'completed', 'stopped', 'failed', 'unknown'] as const;
export const receiptId = z.uuidv4();
export const receiptFile = z.object({ version: z.literal(1), id: receiptId, endpointHash: z.hash('sha256') }).strict();
export type TaskReceipt = z.infer<typeof receiptFile>;
export const receiptStatus = z.object({
  id: receiptId, state: z.enum(states), received: z.boolean().nullable(), dispatched: z.boolean().nullable(),
  stopReason: z.enum(['end_turn', 'cancelled', 'refusal', 'max_tokens', 'max_turn_requests']).optional(),
}).strict();
export type TaskReceiptStatus = z.infer<typeof receiptStatus>;

export function endpointHash(url: string): string {
  const endpoint = new URL(url);
  endpoint.hash = '';
  return createHash('sha256').update(endpoint.href).digest('hex');
}

export type ReceiptEntry = TaskReceiptStatus & { expires: number };
export interface ReceiptJournal {
  restored: ReceiptEntry[];
  write(entry: ReceiptEntry, prune: boolean): void;
  close(): void;
}
export class TaskReceiptBook {
  private readonly entries: Map<string, ReceiptEntry>;
  constructor(private readonly journal?: ReceiptJournal) {
    this.entries = new Map(journal?.restored.map(entry => [entry.id, entry]));
  }

  private checkpoint(entry: ReceiptEntry, dispatchConfirmed = false): void {
    if (!this.journal) return;
    // Disk stores what a replacement process can honestly report, never a live session.
    const snapshot = { ...entry, expires: Number.isFinite(entry.expires) ? entry.expires : Date.now() + retentionMs };
    if (entry.state === 'reserved' || entry.state === 'received') snapshot.state = 'not_started';
    if (entry.state === 'running') {
      snapshot.state = 'unknown';
      snapshot.dispatched = dispatchConfirmed ? true : null;
    }
    try { this.journal.write(snapshot, entry.state === 'reserved'); }
    catch { throw new AdapterError('receipt_storage', 'Could not persist the task status. No automatic replay was attempted.'); }
  }

  reserve(): string {
    const now = Date.now();
    for (const [id, entry] of this.entries) if (entry.expires <= now) this.entries.delete(id);
    if (this.entries.size >= RECEIPT_LIMIT) throw new AdapterError('receipt_capacity', 'No receipt slots available. No task was submitted.');
    const id = randomUUID();
    const entry: ReceiptEntry = { id, state: 'reserved', received: false, dispatched: false, expires: now + retentionMs };
    this.checkpoint(entry);
    this.entries.set(id, entry);
    return id;
  }

  accept(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.state !== 'reserved' || entry.expires <= Date.now())
      throw new AdapterError('receipt_used', 'Receipt session is expired or already used. This prompt was not dispatched.');
    const next: ReceiptEntry = { ...entry, state: 'received', received: true, expires: Infinity };
    this.checkpoint(next); this.entries.set(id, next);
  }

  dispatch(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.state !== 'received') throw new AdapterError('receipt_closed', 'Receipt session ended before dispatch.');
    const next: ReceiptEntry = { ...entry, state: 'running', dispatched: true };
    this.checkpoint(next); this.entries.set(id, next);
  }

  confirmDispatch(id: string): void {
    const entry = this.entries.get(id);
    if (this.journal && entry?.state === 'running') {
      // The adapter already owns the call. A failed checkpoint leaves the durable
      // pre-dispatch uncertainty in place; don't orphan or repeat the original work.
      try { this.checkpoint(entry, true); } catch { /* A terminal commit can still succeed. */ }
    }
  }

  finish(id: string, reason?: StopReason, jobFailed = false): void {
    const entry = this.entries.get(id);
    if (!entry || entry.expires <= Date.now() || !['reserved', 'received', 'running'].includes(entry.state)) return;
    const next: ReceiptEntry = { ...entry, ...(reason ? { stopReason: reason } : {}), expires: Date.now() + retentionMs,
      state: !entry.dispatched ? 'not_started' : reason === 'end_turn' ? 'completed' : jobFailed ? 'failed'
        : reason && reason !== 'cancelled' ? 'stopped' : 'unknown' };
    try { this.checkpoint(next); }
    catch (error) {
      this.entries.set(id, { ...entry, state: entry.dispatched ? 'unknown' : 'not_started', expires: next.expires });
      throw error;
    }
    this.entries.set(id, next);
  }

  lookup(id: string): TaskReceiptStatus {
    const entry = this.entries.get(id);
    if (!entry || entry.expires <= Date.now()) return { id, state: 'unknown', received: null, dispatched: null };
    const { expires: _expires, ...status } = entry;
    return status;
  }
}
