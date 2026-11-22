import type { ManifestOf } from '../manifest.js';
import type { AdapterSession, Turn } from '../types.js';
import { AdapterError, getPath } from '../types.js';

async function* sseData(response: Response, maxBytes: number): AsyncGenerator<string> {
  if (!response.body) throw new AdapterError('invalid_output', 'HTTP response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '', bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new AdapterError('output_limit', 'HTTP response exceeded maxOutputBytes.');
      pending += decoder.decode(value, { stream: true });
      pending = pending.replace(/\r\n/g, '\n');
      let index: number;
      while ((index = pending.indexOf('\n\n')) >= 0) {
        const event = pending.slice(0, index); pending = pending.slice(index + 2);
        const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (data) yield data;
      }
    }
    if (pending.trim()) {
      const data = pending.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (data) yield data;
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function httpSession(config: ManifestOf<'http'>): AdapterSession {
  return {
    async run(turn: Turn) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', ...config.headers };
      if (config.apiKeyEnv) {
        const key = process.env[config.apiKeyEnv];
        if (!key) throw new AdapterError('auth_required', `Set ${config.apiKeyEnv} before starting this wrapper.`);
        headers.Authorization = `Bearer ${key}`;
      }
      const response = await fetch(config.url, {
        method: 'POST', headers, signal: turn.signal, redirect: 'error',
        body: JSON.stringify({ model: config.model, stream: config.stream, messages: [...turn.history, { role: 'user', content: turn.text }] }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new AdapterError(response.status === 401 || response.status === 403 ? 'auth_required' : 'http_error', `Backend HTTP status ${response.status}.`);
      }
      if (response.status === 202) {
        await response.body?.cancel();
        throw new AdapterError('http_job_pending', 'HTTP 202 is an acknowledgement, not a completed chat response. Use a recipe with a job poll.');
      }
      let emitted = false, finished = false;
      if (config.stream) {
        for await (const data of sseData(response, config.maxOutputBytes)) {
          if (data === '[DONE]') { finished = true; break; }
          const event: unknown = JSON.parse(data);
          if (getPath(event, 'error')) throw new AdapterError('backend_error', 'Backend returned a streaming error.');
          const text = getPath(event, 'choices.0.delta.content');
          if (typeof text === 'string' && text) { await turn.emit(text); emitted = true; }
          const reason = getPath(event, 'choices.0.finish_reason');
          if (reason != null) {
            if (reason !== 'stop') throw new AdapterError('incomplete_output', `Backend ended with ${String(reason)}, not a complete text response.`);
            finished = true;
          }
          if (getPath(event, 'choices.0.delta.tool_calls')) throw new AdapterError('unsupported_tool', 'This API adapter does not execute model tool calls.');
        }
        if (!finished) throw new AdapterError('truncated_output', 'HTTP stream closed without a completion marker.');
      } else {
        const chunks: Uint8Array[] = []; let size = 0;
        if (!response.body) throw new AdapterError('invalid_output', 'HTTP response has no body.');
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > config.maxOutputBytes) throw new AdapterError('output_limit', 'HTTP response exceeded maxOutputBytes.');
          chunks.push(chunk);
        }
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (getPath(body, 'error') || getPath(body, 'choices.0.message.tool_calls')) throw new AdapterError('unsupported_output', 'Backend returned an error or unsupported tool call.');
        const reason = getPath(body, 'choices.0.finish_reason');
        if (reason != null && reason !== 'stop') throw new AdapterError('incomplete_output', `Backend ended with ${String(reason)}.`);
        const text = getPath(body, 'choices.0.message.content');
        if (typeof text === 'string' && text) { await turn.emit(text); emitted = true; }
      }
      if (!emitted) throw new AdapterError('empty_output', 'HTTP backend returned no text.');
      return 'end_turn';
    },
    async close() {},
  };
}
