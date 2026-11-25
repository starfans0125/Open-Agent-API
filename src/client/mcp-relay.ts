/**
 * `oaa mcp-relay --socket <path> --token-file <path>`：调用方工具的 stdio MCP 中继
 * （docs/harness.md「外部智能体的桥接是怎么工作的」）。
 *
 * 由 ACP 智能体按 `session/new` 的 `mcpServers` 启动。启动后连上执行机器的本机 Unix 域套接字，
 * 出示令牌、取回工具清单；`tools/list` 返回调用方工具，`tools/call` 转给执行机器并等待结果，
 * 结果作为 MCP 文本内容返回（错误时 `isError: true`）。stdout 只承载 MCP 协议，日志写 stderr；
 * 套接字断开时以非零退出。不读写其它任何东西。
 *
 * 等待调用方结果期间，对带了 `_meta.progressToken` 的 `tools/call` 每隔一段时间（默认 15 秒，
 * `--progress-interval-ms` 或环境变量 `OAA_MCP_RELAY_PROGRESS_MS` 可改）发一次
 * `notifications/progress`，供「收到进度即重置超时」的 MCP 客户端保活。没有令牌时不发。
 */
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { CALLER_RELAY_NAME, readRelayLines } from '../engines/caller-relay.js';
import { Fault } from '../core/util.js';
import { PRODUCT_VERSION } from '../core/version.js';

const log = (line: string) => process.stderr.write(`oaa mcp-relay: ${line}\n`);
const connectionLost = 'The relay lost its connection to the worker.';
const cancelled = 'The agent abandoned this caller tool call.';
export const RELAY_PROGRESS_INTERVAL_MS = 15_000;
const progressInterval = (value?: string) => {
  const n = Number(value ?? process.env.OAA_MCP_RELAY_PROGRESS_MS);
  return Number.isFinite(n) && n >= 10 ? Math.floor(n) : RELAY_PROGRESS_INTERVAL_MS;
};

/** 运行中继，直到套接字断开（返回 2）、令牌被拒（返回 3）或 stdin 关闭（返回 0）。 */
export async function runMcpRelay(
  socketPath?: string,
  tokenFile?: string,
  progressIntervalMs?: string,
): Promise<number> {
  const interval = progressInterval(progressIntervalMs);
  if (!socketPath || !tokenFile)
    throw new Fault('invalid_request', 'mcp-relay needs --socket and --token-file.');
  const token = (await readFile(tokenFile, 'utf8')).trim();
  const socket = net.connect(socketPath);
  let seq = 0;
  const waiting = new Map<
    number,
    {
      resolve: (answer: Record<string, unknown>) => void;
      timer?: NodeJS.Timeout;
      removeAbort: () => void;
    }
  >();
  const outgoing = new Map<number, string>();
  let batchTimer: NodeJS.Timeout | undefined;
  let onTools!: (tools: Tool[]) => void;
  const listed = new Promise<Tool[]>((resolve) => (onTools = resolve));
  const done = Promise.withResolvers<number>();
  let ready = false;
  let closed = false;
  const settle = (id: number, answer: Record<string, unknown>) => {
    const pending = waiting.get(id);
    if (!pending) return;
    waiting.delete(id);
    if (pending.timer) clearInterval(pending.timer);
    pending.removeAbort();
    pending.resolve(answer);
  };
  const finish = (code: number) => {
    if (closed) return;
    closed = true;
    clearTimeout(batchTimer);
    batchTimer = undefined;
    outgoing.clear();
    for (const id of waiting.keys()) settle(id, { error: connectionLost });
    done.resolve(code);
  };

  socket.on('error', (error) => log(`socket error: ${error.message}`));
  socket.on('close', () => {
    if (!closed) log(ready ? 'socket closed' : 'connection refused by the worker');
    finish(ready ? 2 : 3);
  });
  readRelayLines(socket, (message) => {
    if (message.type === 'tools' && Array.isArray(message.tools)) {
      ready = true;
      onTools(message.tools as Tool[]);
    } else if (message.type === 'result' && typeof message.id === 'number') {
      settle(message.id, message);
    }
  });
  socket.once('connect', () => socket.write(JSON.stringify({ type: 'hello', token }) + '\n'));

  const tools = await Promise.race([listed, done.promise.then(() => undefined)]);
  if (!tools || closed) return await done.promise;

  const server = new Server(
    { name: CALLER_RELAY_NAME, version: PRODUCT_VERSION },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  // Calls that arrive together leave in one write, so the worker announces them together.
  const forward = (id: number, line: string) => {
    if (!batchTimer)
      batchTimer = setTimeout(() => {
        batchTimer = undefined;
        const batch = [...outgoing.values()].join('');
        outgoing.clear();
        if (!closed && !socket.destroyed) socket.write(batch);
      }, 5);
    outgoing.set(id, line);
  };
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (closed || socket.destroyed)
      return { content: [{ type: 'text' as const, text: connectionLost }], isError: true };
    if (extra.signal.aborted)
      return { content: [{ type: 'text' as const, text: cancelled }], isError: true };
    const callId = ++seq;
    const line =
      JSON.stringify({
        type: 'call',
        id: callId,
        name: request.params.name,
        arguments: request.params.arguments ?? {},
      }) + '\n';
    const progressToken = request.params._meta?.progressToken ?? extra._meta?.progressToken;
    let timer: NodeJS.Timeout | undefined;
    if (progressToken !== undefined) {
      let progress = 0;
      timer = setInterval(() => {
        progress += 1;
        extra
          .sendNotification({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress,
              message: 'Waiting for the caller to return the tool result.',
            },
          })
          .catch(() => {});
      }, interval);
      timer.unref();
    }
    const answer = await new Promise<Record<string, unknown>>((resolve) => {
      const cancel = () => {
        if (!waiting.has(callId)) return;
        const queued = outgoing.delete(callId);
        if (queued && !outgoing.size) {
          clearTimeout(batchTimer);
          batchTimer = undefined;
        }
        settle(callId, { error: cancelled });
        if (!queued && !closed && !socket.destroyed)
          socket.write(JSON.stringify({ type: 'cancel', id: callId }) + '\n');
      };
      waiting.set(callId, {
        resolve,
        timer,
        removeAbort: () => extra.signal.removeEventListener('abort', cancel),
      });
      extra.signal.addEventListener('abort', cancel, { once: true });
      forward(callId, line);
    });
    return typeof answer.output === 'string'
      ? { content: [{ type: 'text' as const, text: answer.output }] }
      : { content: [{ type: 'text' as const, text: String(answer.error) }], isError: true };
  });
  const transport = new StdioServerTransport();
  const finishInput = () => finish(0);
  transport.onclose = finishInput;
  process.stdin.once('end', finishInput);
  try {
    await server.connect(transport);
    return await done.promise;
  } finally {
    process.stdin.off('end', finishInput);
    finish(0);
    socket.destroy();
    await server.close();
  }
}
