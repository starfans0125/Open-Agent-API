import { AdapterError } from '../types.js';
import { parseProtocolJson } from '../syntax.js';
import { protocolDecoder } from '../utf8.js';

export async function readJsonBody(response: Response, limit: number, kind: string, allowEmpty = false): Promise<unknown> {
  const decoder = protocolDecoder('HTTP response');
  let text = '', bytes = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > limit) throw new AdapterError('output_limit', 'HTTP response exceeded maxOutputBytes.');
      text += decoder.write(chunk);
    }
  }
  if (!bytes) {
    if (allowEmpty) return null;
    throw new AdapterError(kind, 'Backend returned no JSON body.');
  }
  return parseProtocolJson(text + decoder.end(), kind, limit);
}

export async function* sseData(response: Response, limit: number): AsyncGenerator<string> {
  if (!response.body) throw new AdapterError('invalid_output', 'HTTP response has no body.');
  const decoder = protocolDecoder('HTTP event stream');
  let remaining = limit, line = '', first = true, afterCR = false;
  const data: string[] = [];
  for await (const chunk of response.body) {
    const end = Math.min(remaining, chunk.length);
    remaining -= end;
    let start = 0;
    for (let i = 0; i < end; i++) {
      const byte = chunk[i];
      if (afterCR) {
        afterCR = false;
        if (byte === 10) { start = i + 1; continue; }
      }
      if (byte !== 13 && byte !== 10) continue;
      afterCR = byte === 13;
      line += decoder.end(chunk.subarray(start, i));
      if (first) { first = false; if (line.startsWith('\uFEFF')) line = line.slice(1); }
      if (line === '') {
        if (data.length) { const event = data.join('\n'); data.length = 0; yield event; }
      } else if (line === 'data') data.push('');
      else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
      line = ''; start = i + 1;
    }
    if (start < end) line += decoder.write(chunk.subarray(start, end));
    if (end !== chunk.length) throw new AdapterError('output_limit', 'HTTP response exceeded maxOutputBytes.');
  }
  // Validate any trailing bytes, but EOF never dispatches a pending event.
  decoder.end();
}
