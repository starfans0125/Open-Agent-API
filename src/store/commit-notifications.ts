import type { EventEmitter } from 'node:events';
export type CommitNotice = { name: string; value: unknown };
export class CommitNotifications {
  private notifications: CommitNotice[] = [];
  private notifying = false;
  constructor(private readonly events: EventEmitter) {}
  clear() {
    this.notifications = [];
  }
  single(name: string, value: unknown) {
    this.publish([{ name, value }]);
  }
  wake(callback: () => void) {
    try {
      callback();
    } catch {
      process.emitWarning('Terminal state is durable; its downstream wakeup failed.', {
        code: 'OAA_TERMINAL_HOOK_FAILED',
      });
    }
  }
  publish(batch: CommitNotice[]): void {
    // Reentrant observers may write more events; never deliver them ahead of this committed batch.
    this.notifications.push(...batch);
    if (this.notifying) return;
    this.notifying = true;
    try {
      while (this.notifications.length) {
        const { name, value } = this.notifications.shift()!;
        for (const listener of this.events.rawListeners(name)) {
          const failed = () => {
            this.events.off(name, listener as (...args: unknown[]) => void);
            process.emitWarning('Detached a failing store observer after commit.', {
              code: 'OAA_OBSERVER_FAILED',
            });
          };
          try {
            const result = listener.call(this.events, value);
            if (result && typeof result.then === 'function')
              void Promise.resolve(result).catch(failed);
          } catch {
            failed();
          }
        }
      }
    } finally {
      this.notifying = false;
    }
  }
}
