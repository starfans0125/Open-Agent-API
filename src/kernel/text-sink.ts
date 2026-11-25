import type { Run } from '../core/contracts.js';
import { finishOutput, type EventInput } from '../store/output.js';
import type { Store } from '../store/store.js';
import { Fault, id } from '../core/util.js';
import { AGENT_LIMITS } from '../core/limits.js';

const OUTPUT_LIMIT = AGENT_LIMITS.outputTextChars;
const BATCH = 1024;
type Target = { id: string; index: number; needsOpening: boolean };

function openOutput(target: Target): EventInput[] {
  return [
    {
      type: 'response.output_item.added',
      data: {
        output_index: target.index,
        item: {
          id: target.id,
          type: 'message',
          role: 'assistant',
          status: 'in_progress',
          content: [],
        },
      },
    },
    {
      type: 'response.content_part.added',
      data: {
        item_id: target.id,
        output_index: target.index,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [], logprobs: [] },
      },
    },
  ];
}

/**
 * 一次运行的文本输出写入器。
 *
 * 文本按到达顺序分批落盘。写锁等待期间只保留已经接收的文本；收尾、审批和进度等到
 * 前面的批次已确认才继续。批量改变的是事务数量，不改变公开的事件条数、顺序和内容。
 */
export class RunTextSink {
  private sink: Target | undefined;
  private pending: string[] = [];
  private accepted: number;
  private nextIndex: number;
  private tail?: Promise<void>;
  private writing = false;
  private reentrant?: PromiseWithResolvers<void>;
  private failure?: { cause: unknown };
  private controls = 0;
  private controlBytes = 0;
  private scheduled = false;
  private holding = false;

  constructor(
    private readonly store: Store,
    private readonly run: Run,
    /** 运行已被中止时不再接收新文本。 */
    private readonly aborted: () => boolean,
    /** 输出超限或落盘失败：由调用方记录错误并中止运行。 */
    private readonly fail: (fault: Fault) => void,
  ) {
    this.accepted = run.output.reduce((sum, m) => sum + m.text.length, 0);
    this.nextIndex = run.output.length;
  }

  /** Includes an accepted item still waiting for its first commit; never replay its producer. */
  get open(): boolean {
    return this.sink !== undefined;
  }

  /** 当前是否处于缓冲扣留状态（结构化输出修复或强制工具未确认前）。 */
  get held(): boolean {
    return this.holding;
  }

  /**
   * Structured output: while held, text is not recorded at all. The answer is checked first and
   * written out in one piece once it fits (kernel/structured-output.ts).
   */
  hold(on: boolean): void {
    this.holding = on;
  }

  emit(delta: string): void {
    if (!delta || this.holding || this.failure || this.aborted()) return;
    if (!this.canBuffer(delta.length)) return;
    this.accepted += delta.length;
    this.sink ??= { id: id('msg'), index: this.nextIndex++, needsOpening: true };
    this.pending.push(delta);
    this.schedule();
  }
  canBuffer(chars: number) {
    if (this.accepted + chars <= OUTPUT_LIMIT) return true;
    this.fail(new Fault('output_too_large', 'Agent output exceeds limit.', 413));
    return false;
  }
  private schedule() {
    if (this.pending.length && !this.scheduled && !this.tail && !this.failure) {
      this.scheduled = true;
      const flush = () => {
        this.scheduled = false;
        this.flush();
      };
      // Open with the text already received in this turn, without waiting for another chunk.
      if (this.sink?.needsOpening) queueMicrotask(flush);
      else setImmediate(flush);
    }
  }
  private enqueue(write: () => void | Promise<void>): void | Promise<void> {
    const failed = (cause: unknown) => {
      this.failure ??= { cause };
      this.pending = [];
      this.fail(
        new Fault(
          'persistence_failed',
          'Output could not be persisted. Execution was stopped.',
          500,
        ),
      );
    };
    const invoke = (): void | Promise<void> => {
      if (this.failure) return;
      try {
        return write()?.catch(failed);
      } catch (error) {
        failed(error);
      }
    };
    const earlier = this.outstanding();
    let wait: void | Promise<void>;
    if (earlier) wait = earlier.then(invoke);
    else {
      this.writing = true;
      try {
        wait = invoke();
      } finally {
        this.writing = false;
      }
      const gate = this.reentrant;
      if (gate) {
        this.reentrant = undefined;
        if (wait) void wait.then(gate.resolve, gate.reject);
        else gate.resolve();
        return wait;
      }
    }
    if (!wait) return;
    const done = wait.finally(() => {
      if (this.tail === done) {
        this.tail = undefined;
        this.schedule();
      }
    });
    this.tail = done;
    return done;
  }
  private outstanding() {
    // An observer may reenter synchronously, before an asynchronous write has returned its promise.
    return (
      this.tail ??
      (this.writing ? (this.reentrant ??= Promise.withResolvers<void>()).promise : undefined)
    );
  }

  /** 把攒下的增量落盘。`rethrow` 为真时把存储层的原始错误抛给调用方，否则按落盘失败处理。 */
  flush(rethrow = false): void | Promise<void> {
    const target = this.sink,
      deltas = this.pending;
    this.pending = [];
    const wait =
      deltas.length && target
        ? this.enqueue(() => this.writeDeltas(target, deltas))
        : this.outstanding();
    if (!rethrow) return wait;
    const check = () => {
      if (this.failure) throw this.failure.cause;
    };
    return wait ? wait.then(check) : check();
  }
  private writeDeltas(target: Target, deltas: string[]) {
    let offset = 0;
    const next = (): void | Promise<void> => {
      const events = target.needsOpening ? openOutput(target) : [];
      const part = deltas.slice(offset, offset + BATCH - events.length);
      offset += part.length;
      target.needsOpening = false;
      for (const delta of part)
        events.push({
          type: 'response.output_text.delta',
          data: {
            item_id: target.id,
            output_index: target.index,
            content_index: 0,
            delta,
            logprobs: [],
          },
        });
      const wait = this.store.recordOutput(this.run, events);
      if (offset === deltas.length) return wait;
      // One writer turn cannot monopolize the loop with the entire buffered response.
      const more = () => new Promise<void>((resolve) => setImmediate(resolve)).then(next);
      return wait ? wait.then(more) : more();
    };
    return next();
  }

  /** 先落盘，再给出结束当前输出消息的事件；还没有输出时返回空数组。 */
  finish(status: 'completed' | 'incomplete'): EventInput[] | Promise<EventInput[]> {
    const target = this.sink,
      wait = this.flush();
    const finish = () => this.finished(target, status);
    return wait ? wait.then(finish) : finish();
  }
  private finished(target: Target | undefined, status: 'completed' | 'incomplete'): EventInput[] {
    if (!target) return [];
    const item = this.run.output[target.index];
    return item && item.id === target.id && item.status === 'in_progress'
      ? finishOutput(item, target.index, status)
      : [];
  }
  /** Reserve the next item immediately; later native text cannot append to the pre-tool item. */
  split(publish: (events: EventInput[]) => void | Promise<void>) {
    const target = this.sink,
      deltas = this.pending;
    this.pending = [];
    this.close();
    return this.enqueue(() => {
      const seal = () => {
        const events = this.finished(target, 'completed');
        if (events.length) return publish(events);
        return undefined;
      };
      const wrote = target && deltas.length ? this.writeDeltas(target, deltas) : undefined;
      return wrote ? wrote.then(seal) : seal();
    });
  }
  /** Non-text frames can arrive without transport backpressure. Bound only those retained
   * behind a text write, not approvals already registered and waiting for a human decision. */
  control<T>(
    data: Record<string, unknown>,
    start: (data: Record<string, unknown>) => T,
    split?: (events: EventInput[]) => void | Promise<void>,
  ): T | Promise<T> {
    const wait = split ? this.split(split) : this.flush();
    if (!wait) {
      return start(data);
    }
    let encoded = '',
      bytes: number;
    try {
      encoded = JSON.stringify(data);
      bytes = Buffer.byteLength(encoded);
    } catch {
      bytes = Infinity;
    }
    if (this.controls >= 64 || this.controlBytes + bytes > 1024 * 1024) {
      const fault = new Fault(
        'node_backpressure',
        'Worker events exceeded the pending output budget.',
        503,
      );
      this.fail(fault);
      throw fault;
    }
    this.controls++;
    this.controlBytes += bytes;
    const release = () => {
      this.controls--;
      this.controlBytes -= bytes;
    };
    // Start the control in FIFO order, but do not hold following output until a human answers.
    return wait.then(
      () => {
        release();
        return start(JSON.parse(encoded));
      },
      (error) => {
        release();
        throw error;
      },
    );
  }

  /** 当前输出消息已经随检查点结束；下一段文本会开出新的消息。 */
  close(): void {
    this.sink = undefined;
  }

  /** A resumed orchestration may already have committed its final delta before termination. */
  publishFinalOnce(text: string): EventInput[] | Promise<EventInput[]> {
    const index = this.run.output.length - 1;
    const previous = this.run.output[index];
    if (previous?.text === text)
      return previous.status === 'completed' ? [] : finishOutput(previous, index, 'completed');
    if (previous && !previous.text && previous.status !== 'completed')
      this.sink = { id: previous.id, index, needsOpening: false };
    this.hold(false);
    this.emit(text);
    return this.finish('completed');
  }
}
