import { Fault, checkAbort } from '../core/util.js';

type ReadLimits = { maxBytes?: number; limitCode?: string };

/** Release an unused body without waiting for the transport or disturbing another reader. */
export function discardResponseBody(response: Response | undefined): void {
  const body = response?.body;
  if (body && !body.locked) void body.cancel().catch(() => {});
}

/** With allowInBudgetPrefix, a consumer may finish at the limit; reading past it still fails. */
export async function* responseChunks(
  response: Response,
  signal: AbortSignal,
  { maxBytes = 8 * 1024 * 1024, limitCode = 'upstream_output_limit' }: ReadLimits,
  allowInBudgetPrefix = false,
): AsyncGenerator<Uint8Array> {
  if (signal.aborted) discardResponseBody(response);
  checkAbort(signal);
  if (!response.body) return;
  const reader = response.body.getReader();
  let remaining = maxBytes;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    checkAbort(signal);
    while (true) {
      let next = await reader.read();
      checkAbort(signal);
      if (next.done) break;
      if (next.value.byteLength > remaining) {
        if (allowInBudgetPrefix && remaining > 0) {
          // A complete event may end inside the admitted prefix of this read. Do not pin
          // an oversized transport allocation while a consumer is paused on that event.
          next = {
            done: false,
            value:
              next.value.buffer.byteLength > maxBytes
                ? new Uint8Array(next.value.subarray(0, remaining))
                : next.value.subarray(0, remaining),
          };
          yield next.value;
          checkAbort(signal);
        }
        throw new Fault(limitCode, `Response exceeds the ${maxBytes}-byte limit.`, 502);
      }
      remaining -= next.value.byteLength;
      yield next.value;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    // Cancellation closes this reader immediately. A transport (or another tee branch) can
    // acknowledge it much later; that acknowledgement is not part of the model's result.
    cancel();
    reader.releaseLock();
  }
}

/** 一条 SSE 事件。`event` 缺省为 `message`；`id` 只在该事件带了 `id:` 行时出现。`dataBytes` 为按需附上的本地实测值。 */
export type SseMessage = { id?: string; event: string; data: string; dataBytes?: number };
const fieldNames = ['data', 'event', 'id', 'retry'];

/**
 * 增量 SSE 解析器，按 WHATWG「event stream interpretation」规则自行实现：
 * 以空行分隔事件；`:` 开头是注释；`field: value` 只去掉冒号后的一个空格；多条 `data:` 用
 * 换行连接；没有 `data:` 的事件不派发；未知字段和 `retry:` 被忽略。输入必须已经把 CR / CRLF
 * 归一成 LF。尚未以空行结束的事件留在缓冲里，流结束时由调用方丢弃。
 */
class SseParser {
  private name: string | undefined = '';
  private field: 'data' | 'event' | 'id' | 'ignore' | undefined;
  private skipSpace = false;
  private value = '';
  // Counts the name up to the colon, then the non-data field. Data uses its own event budget.
  private lineBytes = 0;
  private data: string | string[] | undefined;
  private dataBytes = 0;
  private event = '';
  private id: string | undefined;

  constructor(
    private readonly limit: number,
    private readonly includeDataBytes: boolean,
    private readonly overflow: () => Error,
  ) {}

  *feed(text: string): Generator<SseMessage> {
    let start = 0;
    while (start < text.length) {
      const end = text.indexOf('\n', start);
      if (end < 0) {
        this.append(text.slice(start));
        return;
      }
      // Most model events are a single complete data line; avoid building a partial field for it.
      if (
        this.field === undefined &&
        this.lineBytes === 0 &&
        end - start >= 5 &&
        text.startsWith('data:', start)
      ) {
        const value = text.slice(start + 5 + (text.charCodeAt(start + 5) === 0x20 ? 1 : 0), end);
        this.chargeData(Buffer.byteLength(value) + (this.data === undefined ? 0 : 1));
        this.keepData(value);
        start = end + 1;
        continue;
      }
      if (end > start) this.append(text.slice(start, end));
      start = end + 1;
      const event = this.endLine();
      if (event) yield event;
    }
  }

  private chargeData(bytes: number) {
    this.dataBytes += bytes;
    if (this.dataBytes > this.limit) throw this.overflow();
  }
  private keepData(value: string) {
    if (this.data === undefined) this.data = value;
    else if (typeof this.data === 'string') this.data = [this.data, value];
    else this.data.push(value);
  }
  private openField() {
    const n = this.name;
    this.field = n === 'data' || n === 'event' || n === 'id' ? n : 'ignore';
    // Only a separator between two data fields is part of the dispatched payload.
    if (this.field === 'data' && this.data !== undefined) this.chargeData(1);
    if (this.field !== 'ignore' || n === 'retry') this.lineBytes = 0;
    else if (this.lineBytes > this.limit) throw this.overflow();
    this.skipSpace = true;
  }

  private append(fragment: string) {
    if (this.field === undefined) {
      const colon = fragment.indexOf(':'),
        head = colon < 0 ? fragment : fragment.slice(0, colon);
      this.lineBytes += Buffer.byteLength(head);
      // No recognized field name is longer than five characters; discard other names.
      if (this.name !== undefined)
        this.name = this.name.length + head.length <= 5 ? this.name + head : undefined;
      if (this.lineBytes > this.limit) {
        const prefix = this.name;
        if (prefix === undefined || !fieldNames.some((field) => field.startsWith(prefix)))
          throw this.overflow();
      }
      if (colon < 0) return;
      this.openField();
      fragment = fragment.slice(colon + 1);
    }
    if (!fragment) return;
    if (this.skipSpace) {
      this.skipSpace = false;
      if (fragment.charCodeAt(0) === 0x20) fragment = fragment.slice(1);
    }
    // TextDecoder supplies complete scalar values. Measure each new fragment, not the prefix.
    const bytes = Buffer.byteLength(fragment);
    if (this.field === 'data') this.chargeData(bytes);
    else {
      this.lineBytes += bytes;
      if (this.lineBytes > this.limit) throw this.overflow();
    }
    if (this.field !== 'ignore') this.value += fragment;
  }

  private endLine(): SseMessage | undefined {
    if (this.field === undefined && this.lineBytes === 0) {
      const message =
        this.data !== undefined
          ? {
              ...(this.id !== undefined ? { id: this.id } : {}),
              event: this.event || 'message',
              data: typeof this.data === 'string' ? this.data : this.data.join('\n'),
              ...(this.includeDataBytes ? { dataBytes: this.dataBytes } : {}),
            }
          : undefined;
      this.data = undefined;
      this.dataBytes = 0;
      this.event = '';
      this.id = undefined;
      return message;
    }
    if (this.field === undefined) this.openField(); // A colonless field has an empty value.
    if (this.field === 'data') this.keepData(this.value);
    else if (this.field === 'event') this.event = this.value;
    else if (this.field === 'id' && !this.value.includes('\0')) this.id = this.value;
    this.name = '';
    this.field = undefined;
    this.lineBytes = 0;
    this.value = '';
    return undefined;
  }
}

/** A finite HTTP response, never a reconnecting/retrying EventSource. */
export async function* readSseStream(
  response: Response,
  signal: AbortSignal,
  limits: ReadLimits & { maxEventBytes?: number; includeDataBytes?: boolean } = {},
): AsyncGenerator<SseMessage> {
  const maxEventBytes = limits.maxEventBytes ?? 2 * 1024 * 1024;
  const overflow = () =>
    new Fault(
      limits.limitCode ?? 'upstream_output_limit',
      `SSE event exceeds the ${maxEventBytes}-byte limit.`,
      502,
    );
  const parser = new SseParser(maxEventBytes, !!limits.includeDataBytes, overflow);
  const decoder = new TextDecoder(); // UTF-8 decoding already removes one leading BOM.
  let afterCR = false;
  const normalize = (text: string) => {
    if (!text) return '';
    if (afterCR && text.startsWith('\n')) text = text.slice(1);
    afterCR = text.endsWith('\r');
    // Normalize bare CR immediately: waiting for another chunk to distinguish CRLF would delay
    // an already complete terminal event on an open socket.
    return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
  };
  for await (const chunk of responseChunks(response, signal, limits, true)) {
    // Bound decoding work and hand off each complete event before inspecting the next one.
    for (let offset = 0; offset < chunk.byteLength; offset += 16_384) {
      checkAbort(signal);
      const text = decoder.decode(chunk.subarray(offset, offset + 16_384), { stream: true });
      for (const event of parser.feed(normalize(text))) {
        yield event;
        checkAbort(signal);
      }
    }
  }
  for (const event of parser.feed(normalize(decoder.decode()))) {
    checkAbort(signal);
    yield event;
  }
  // EOF is not an event delimiter: an unfinished terminal frame cannot prove success, so
  // whatever is still buffered in the parser is dropped with it.
}

export async function readResponseText(
  response: Response,
  signal: AbortSignal,
  limits: ReadLimits = {},
): Promise<string> {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for await (const chunk of responseChunks(response, signal, limits))
    chunks.push(decoder.decode(chunk, { stream: true }));
  chunks.push(decoder.decode());
  return chunks.join('');
}
