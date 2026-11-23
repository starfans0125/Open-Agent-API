import { AdapterError } from './types.js';

/** Keep protocol strings exact, including a literal BOM unless the framing removes it. */
export function protocolDecoder(source: string) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  function decode(bytes?: Uint8Array, stream = false): string {
    try { return decoder.decode(bytes, { stream }); }
    catch { throw new AdapterError('invalid_encoding', `${source} requires valid UTF-8.`); }
  }
  return { write: (bytes: Uint8Array) => decode(bytes, true), end: (bytes?: Uint8Array) => decode(bytes) };
}
