import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AbortableWait } from '../core/abortable-wait.js';
import { checkAbort, Fault } from '../core/util.js';

type Workspace = { created: Promise<string>; ready: AbortableWait<string> };

/** Runtime-owned directories for tool-free native turns, stable across resumes in one session. */
export class ReasoningWorkspaces {
  private readonly sessions = new Map<string, Workspace>();
  private readonly active = new Set<Promise<unknown>>();
  private closing?: Promise<void>;

  constructor(private readonly create = () => mkdtemp(path.join(os.tmpdir(), 'oaa-reasoning-'))) {}

  async use<T>(sessionId: string, signal: AbortSignal, run: (directory: string) => Promise<T>) {
    checkAbort(signal);
    if (this.closing) throw new Fault('shutting_down', 'Worker is shutting down.', 503);
    const task = this.directory(sessionId)
      .wait(signal)
      .then((directory) => {
        checkAbort(signal);
        return run(directory);
      });
    this.active.add(task);
    try {
      return await task;
    } finally {
      this.active.delete(task);
    }
  }

  private directory(sessionId: string): AbortableWait<string> {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing.ready;
    const created = Promise.resolve()
      .then(this.create)
      .catch((error) => {
        this.sessions.delete(sessionId);
        throw error;
      });
    const ready = new AbortableWait(created);
    this.sessions.set(sessionId, { created, ready });
    return ready;
  }

  close(): Promise<void> {
    return (this.closing ??= this.drain());
  }

  private async drain(): Promise<void> {
    await Promise.allSettled(this.active);
    // A cancelled waiter may have left its shared allocation running with no observers.
    const roots = await Promise.allSettled(
      [...this.sessions.values()].map(({ created }) => created),
    );
    this.sessions.clear();
    let failure: unknown;
    for (const root of roots) {
      if (root.status === 'fulfilled') {
        try {
          await rm(root.value, { recursive: true, force: true });
        } catch (error) {
          failure ??= error;
        }
      }
    }
    if (failure) throw failure;
  }
}
