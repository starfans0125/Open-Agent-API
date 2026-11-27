import type { ModelResult, ToolCall } from '../core/contracts.js';
import { Fault } from '../core/util.js';
import { readSseStream } from './http-stream.js';
import { parseToolArguments } from './model-tools.js';
import { modelFrame, modelObject, modelUsage, tokenCount, type Wire } from './model-wire.js';
import { responseMessageText, ResponsesText } from './responses-text.js';

type Outcome = Pick<ModelResult, 'text' | 'calls' | 'usage' | 'finish'> & {
  items?: Wire[];
  suffix?: string;
};
type Terminal = 'response.completed' | 'response.incomplete';
type Event = Wire & { response?: Wire & { error?: Wire }; error?: Wire };
const invalid = (message: string) => new Fault('invalid_model_result', message, 502);

function terminalOutcome(type: Terminal, final: Wire): Outcome {
  const truncated = type === 'response.incomplete';
  const status = truncated ? 'incomplete' : 'completed';
  if (
    (final.status !== undefined && final.status !== status) ||
    final.error != null ||
    (!truncated && final.incomplete_details != null)
  )
    throw invalid('Responses terminal event contradicts its response snapshot.');
  if (truncated) {
    const details =
      final.incomplete_details == null ? undefined : modelObject(final.incomplete_details);
    if (details?.reason !== 'max_output_tokens')
      throw new Fault(
        'upstream_incomplete',
        'Responses ended incomplete without a token-limit result.',
        502,
      );
  }
  if (!Array.isArray(final.output)) throw invalid('Provider returned a malformed protocol object.');
  const reported = final.usage == null ? undefined : modelObject(final.usage);
  const usage = modelUsage(
    tokenCount(reported?.input_tokens),
    tokenCount(reported?.output_tokens),
    tokenCount(reported?.total_tokens),
  );
  const calls: ToolCall[] = [],
    text: string[] = [];
  for (const raw of final.output) {
    const item = modelObject(raw);
    if (item.type === 'message') {
      if (
        !truncated &&
        (item.role == null || item.role === 'assistant') &&
        item.status != null &&
        item.status !== 'completed'
      )
        throw invalid('Responses returned an unfinished output message.');
      const content = responseMessageText(item);
      if (content === undefined) throw invalid('Responses returned a malformed output message.');
      text.push(content);
    } else if (!truncated && item.type === 'function_call') {
      if (
        typeof item.call_id !== 'string' ||
        !item.call_id ||
        typeof item.name !== 'string' ||
        !item.name ||
        (item.status != null && item.status !== 'completed') ||
        (item.arguments != null && typeof item.arguments !== 'string')
      )
        throw invalid('Responses returned an incomplete or malformed function call.');
      calls.push({
        id: item.call_id,
        name: item.name,
        arguments: parseToolArguments(item.name, item.arguments ?? ''),
      });
    }
  }
  // A length-limited result can contain partial function JSON and opaque items; neither is replayable.
  return {
    text: text.join(''),
    calls,
    usage,
    finish: truncated ? 'length' : calls.length ? 'tool_calls' : 'stop',
    ...(!truncated ? { items: final.output as Wire[] } : {}),
  };
}

export async function readResponsesTurn(
  response: Response,
  signal: AbortSignal,
  delta: (s: string) => void,
): Promise<Outcome> {
  let id: string | undefined;
  const text = new ResponsesText(delta);
  for await (const frame of readSseStream(response, signal)) {
    if (frame.data === '[DONE]') break;
    if (!frame.data) continue;
    const e = modelFrame<Event>(frame.data);
    if (
      e.type === 'error' ||
      frame.event === 'error' ||
      e.type === 'response.failed' ||
      frame.event === 'response.failed'
    ) {
      const detail = e.response?.error?.message ?? e.message ?? e.error?.message;
      throw new Fault(
        'upstream_failed',
        typeof detail === 'string' ? detail : 'Upstream response failed.',
        502,
      );
    }
    if (e.type === 'response.cancelled' || frame.event === 'response.cancelled')
      throw new Fault(
        'upstream_incomplete',
        'Responses was cancelled by the upstream provider.',
        502,
      );
    if (frame.event.startsWith('response.') && frame.event !== e.type)
      throw invalid('Responses event name does not match its payload.');
    if (e.type === 'response.completed' || e.type === 'response.incomplete') {
      if (e.error != null) throw invalid('Responses terminal event includes a conflicting error.');
      const final = modelObject(e.response);
      if (
        (id !== undefined && final.id !== id) ||
        (final.id !== undefined && (typeof final.id !== 'string' || !final.id))
      )
        throw invalid('Responses terminal event does not identify the original response.');
      const outcome = terminalOutcome(e.type, final);
      return { ...outcome, ...text.finish(outcome.text, outcome.finish === 'length') };
    } else if (
      e.type === 'response.created' ||
      e.type === 'response.in_progress' ||
      e.type === 'response.queued'
    ) {
      const observed = e.response?.id;
      if (observed === undefined) continue;
      if (typeof observed !== 'string' || !observed || (id !== undefined && observed !== id))
        throw invalid('Responses stream changed response identity.');
      id = observed;
    } else text.observe(e);
  }
  throw new Fault('upstream_truncated', 'Upstream ended without a terminal response.', 502);
}
