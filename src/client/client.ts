import { readFile } from 'node:fs/promises';
import { processLocale } from '../core/locale.js';
import { Fault, checkAbort, deadlineTimer } from '../core/util.js';
import { validateEndpoint } from '../config/config.js';
import { MAX_SKILL_EXPORT_FILE_BYTES } from '../core/skill-files.js';
import { readGatewayBytes, type GatewayBody } from './response-bytes.js';
export type RequestOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  idempotencyKey?: string;
  ifAbsent?: boolean;
};
export class GatewayClient {
  constructor(
    readonly url: string,
    private token: string,
  ) {
    validateEndpoint(url);
  }
  static async fromOptions(url?: string, tokenFile?: string): Promise<GatewayClient> {
    const endpoint = url ?? process.env.OAA_GATEWAY_URL ?? 'http://127.0.0.1:8787';
    const file = tokenFile ?? process.env.OAA_TOKEN_FILE;
    if (!file) throw new Fault('token_required', 'Set OAA_TOKEN_FILE or pass --token-file.');
    return new GatewayClient(endpoint, (await readFile(file, 'utf8')).trim());
  }
  async request<T = Record<string, unknown>>(
    method: string,
    endpoint: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<T> {
    const { bytes } = await this.fetchBytes(method, endpoint, body, options, 24 * 1024 * 1024);
    let result: unknown;
    try {
      result = bytes.length ? JSON.parse(bytes.toString('utf8')) : {};
    } catch {
      throw new Fault('invalid_gateway_response', 'Gateway returned invalid JSON.', 502);
    }
    return result as T;
  }
  async download(
    fileId: string,
    options: RequestOptions = {},
    maxBytes = 8 * 1024 * 1024,
  ): Promise<Buffer> {
    return (
      await this.fetchBytes(
        'GET',
        `/v1/files/${encodeURIComponent(fileId)}/content`,
        undefined,
        options,
        maxBytes,
      )
    ).bytes;
  }
  async agentMetadata(
    agent: string,
    version: string,
    options: RequestOptions = {},
    maxBytes = 4 * 1024 * 1024,
  ): Promise<Buffer> {
    return (
      await this.fetchBytes(
        'GET',
        `/v1/catalog/agent/content?${new URLSearchParams({ agent, agent_version: version })}`,
        undefined,
        options,
        maxBytes,
      )
    ).bytes;
  }
  async skillFile(
    agent: string,
    version: string,
    skill: string,
    file: string,
    options: RequestOptions = {},
  ) {
    return (
      await this.fetchBytes(
        'GET',
        `/v1/catalog/skill/content?${new URLSearchParams({ agent, agent_version: version, skill, file })}`,
        undefined,
        options,
        MAX_SKILL_EXPORT_FILE_BYTES,
      )
    ).bytes;
  }
  private async fetchBytes(
    method: string,
    endpoint: string,
    body: unknown,
    options: RequestOptions,
    limit: number,
  ) {
    const target = new URL(endpoint, this.url);
    if (
      !endpoint.startsWith('/') ||
      endpoint.startsWith('//') ||
      target.origin !== new URL(this.url).origin
    )
      throw new Fault(
        'invalid_gateway_path',
        'Requests must stay on the configured gateway origin.',
      );
    if (
      options.idempotencyKey !== undefined &&
      !/^[\x21-\x7e]{1,200}$/.test(options.idempotencyKey)
    )
      throw new Fault(
        'invalid_idempotency_key',
        'Use 1-200 printable ASCII characters without spaces.',
      );
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new Fault(
        'invalid_request',
        'Response byte limit must be a non-negative safe integer.',
        400,
      );
    const timeoutMs = options.timeoutMs ?? 35_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)
      throw new Fault(
        'invalid_request',
        'Gateway timeout must be a non-negative integer within the timer range.',
        400,
      );
    const callerSignal = options.signal;
    const deadline = deadlineTimer(timeoutMs);
    let signal: AbortSignal;
    try {
      signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
    } catch (error) {
      deadline.clear();
      throw error;
    }
    let response: Response, bytes: GatewayBody;
    try {
      checkAbort(signal);
      response = await fetch(target, {
        method,
        redirect: 'error',
        signal,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Accept-Language': processLocale(),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
          ...(options.ifAbsent ? { 'If-None-Match': '*' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      bytes = await readGatewayBytes(response, signal, response.ok ? limit : 65536);
    } catch (error) {
      if (signal.aborted) {
        const timedOut = deadline.signal.aborted && signal.reason === deadline.signal.reason;
        throw new Fault(
          timedOut ? 'gateway_timeout' : 'request_cancelled',
          'Gateway request ended before confirmation. An accepted task may still be running; retry submissions with the same idempotency key.',
          timedOut ? 504 : 499,
        );
      }
      // fetch 连不上（端口没人监听、地址写错）时只抛 TypeError('fetch failed')：换成能告诉新人下一步的码。
      if (error instanceof TypeError)
        throw new Fault('gateway_unreachable', `Cannot reach the gateway at ${this.url}.`, 503);
      throw error;
    } finally {
      deadline.clear();
    }
    // Disposal cannot revoke a limit or a complete response already observed.
    if (bytes === 'too_large')
      throw new Fault(
        'gateway_response_too_large',
        'Gateway response exceeds its bounded reader.',
        502,
      );
    if (!response.ok) {
      let error: { code?: unknown; message?: unknown } | undefined;
      if (bytes !== 'incomplete')
        try {
          error = JSON.parse(bytes.toString('utf8'))?.error;
        } catch {
          /* Only a complete JSON error supplies details. */
        }
      throw new Fault(
        typeof error?.code === 'string' ? error.code.slice(0, 100) : 'gateway_error',
        typeof error?.message === 'string'
          ? error.message.slice(0, 2000)
          : `Gateway returned HTTP ${response.status}`,
        response.status,
      );
    }
    if (bytes === 'incomplete')
      throw new Fault(
        'invalid_gateway_response',
        'Gateway response ended before confirmation. An accepted task may still be running; retry submissions with the same idempotency key.',
        502,
      );
    return { bytes };
  }
}
