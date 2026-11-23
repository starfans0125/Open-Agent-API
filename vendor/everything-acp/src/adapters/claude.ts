import { randomUUID } from 'node:crypto';
import type { ManifestOf } from '../manifest.js';
import type { AdapterSession, SessionContext, Turn } from '../types.js';
import { AdapterError, getPath } from '../types.js';
import { completed, launchForeground, lines, terminate } from '../process.js';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => value && typeof value === 'object' ? value as RecordValue : {};

// This speaks the CLI's bidirectional stream-json protocol, not Claude's ACP adapter.
export function claudeSession(config: ManifestOf<'claude'>, session: SessionContext): AdapterSession {
  const nativeId = randomUUID();
  let resumable = false;
  return {
    async run(turn: Turn) {
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio',
        '--max-budget-usd', String(config.maxBudgetUsd), '--max-turns', String(config.maxTurns),
        resumable ? '--resume' : '--session-id', nativeId, ...config.args];
      const child = launchForeground(config.command, args, session.cwd, config.env);
      const done = completed(child);
      child.stderr.resume();
      child.stdin.on('error', () => {});
      const send = (value: unknown) => { if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(value)}\n`); };
      let cancelled = false, result = false, sentPrompt = false, textEmitted = false;
      const openTools = new Set<string>();
      const seenTools = new Set<string>();
      const streamedMessages = new Set<string>();
      let messageId = '';
      const abort = () => {
        cancelled = true;
        send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } });
        // Closing this private process also bounds cancellation while waiting for a CLI response.
        child.stdin.end();
      };
      turn.signal.addEventListener('abort', abort, { once: true });
      const hardStop = () => { void terminate(child, done).catch(() => {}); };
      turn.signal.addEventListener('abort', hardStop, { once: true });
      try {
        send({ type: 'control_request', request_id: 'eacp-init', request: { subtype: 'initialize', hooks: {} } });
        for await (const line of lines(child.stdout, config.maxOutputBytes)) {
          if (cancelled || turn.signal.aborted) return 'cancelled';
          const event = record(JSON.parse(line));
          if (event.type === 'control_response' && getPath(event, 'response.request_id') === 'eacp-init') {
            if (getPath(event, 'response.subtype') !== 'success') throw new AdapterError('initialization_failed', 'Claude rejected stream initialization.');
            if (sentPrompt) continue;
            send({ type: 'user', session_id: nativeId, parent_tool_use_id: null,
              message: { role: 'user', content: turn.text } });
            sentPrompt = true;
          } else if (!sentPrompt && (event.type === 'stream_event' || event.type === 'assistant' || event.type === 'user' ||
            (event.type === 'control_request' && getPath(event, 'request.subtype') === 'can_use_tool'))) {
            throw new AdapterError('claude_protocol', 'Claude sent turn events before the prompt was submitted.');
          } else if (event.type === 'control_request') {
            const request = record(event.request);
            if (request.subtype === 'can_use_tool') {
              const id = typeof request.tool_use_id === 'string' ? request.tool_use_id : String(event.request_id);
              const decision = await turn.permission({ toolCallId: id, title: String(request.tool_name ?? 'Claude tool'),
                kind: 'other', status: 'pending', rawInput: request.input });
              const allowed = decision.outcome.outcome === 'selected' && ['allow-once', 'allow-session'].includes(decision.outcome.optionId);
              send({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
                response: allowed ? { behavior: 'allow', updatedInput: request.input }
                  : { behavior: 'deny', message: 'Denied by ACP client', interrupt: false } } });
            } else {
              send({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id,
                error: 'This control request is not supported by the wrapper.' } });
            }
          } else if (event.type === 'stream_event') {
            const part = record(event.event);
            if (part.type === 'message_start') messageId = String(getPath(part, 'message.id') ?? randomUUID());
            const delta = record(part.delta);
            if (part.type === 'content_block_delta' && delta.type === 'text_delta' && typeof delta.text === 'string') {
              streamedMessages.add(messageId); textEmitted ||= Boolean(delta.text); await turn.emit(delta.text);
            }
          } else if (event.type === 'assistant' || event.type === 'user') {
            const message = record(event.message);
            if (!Array.isArray(message.content)) continue;
            for (const raw of message.content) {
              const block = record(raw);
              if (event.type === 'assistant' && block.type === 'text' && typeof block.text === 'string' && !streamedMessages.has(String(message.id))) {
                await turn.emit(block.text); textEmitted ||= Boolean(block.text);
              } else if (block.type === 'tool_use') {
                if (typeof block.id !== 'string' || !block.id || seenTools.has(block.id)) throw new AdapterError('claude_protocol', 'Claude tool call has a missing or repeated ID.');
                seenTools.add(block.id); openTools.add(block.id);
                await turn.update({ sessionUpdate: 'tool_call', toolCallId: block.id,
                  title: String(block.name ?? 'Tool'), kind: 'other', status: 'in_progress', rawInput: block.input });
              } else if (block.type === 'tool_result') {
                if (typeof block.tool_use_id !== 'string' || !openTools.has(block.tool_use_id)) throw new AdapterError('claude_protocol', 'Claude tool result has no matching open call.');
                openTools.delete(block.tool_use_id);
                await turn.update({ sessionUpdate: 'tool_call_update', toolCallId: block.tool_use_id,
                  status: block.is_error ? 'failed' : 'completed', rawOutput: block.content });
              }
            }
          } else if (event.type === 'result') {
            if (event.is_error || event.subtype !== 'success') {
              if (typeof event.result === 'string' && /not logged in|authentication|invalid api key/i.test(event.result)) {
                throw new AdapterError('auth_required', 'Claude is not authenticated. Run claude auth login, then retry.');
              }
              throw new AdapterError('backend_result', `Claude returned an error result (${String(event.subtype ?? 'unknown')}).`);
            }
            if (!sentPrompt) throw new AdapterError('claude_protocol', 'Claude reported success before the prompt was submitted.');
            if (openTools.size) throw new AdapterError('incomplete_tools', 'Claude reported success while tools were still running.');
            result = true;
            if (!textEmitted && typeof event.result === 'string') { await turn.emit(event.result); textEmitted = Boolean(event.result); }
            break;
          }
        }
        if (cancelled || turn.signal.aborted) return 'cancelled';
        if (!sentPrompt || !result) throw new AdapterError('unexpected_exit', 'Claude stream closed before the turn completed.');
        if (!textEmitted) throw new AdapterError('empty_output', 'Claude returned no visible response.');
        resumable = true;
        return 'end_turn';
      } finally {
        turn.signal.removeEventListener('abort', abort);
        turn.signal.removeEventListener('abort', hardStop);
        for (const id of openTools) await turn.update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' }).catch(() => {});
        child.stdin.end();
        await terminate(child, done);
      }
    },
    async close() {},
  };
}
