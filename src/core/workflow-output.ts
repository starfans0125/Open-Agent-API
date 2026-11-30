import { isHighSurrogate, isLowSurrogate } from './bounded-json.js';

/** Newline-separated text passed to the next workflow stage or completion trigger. */
export function workflowOutputPreview(messages: readonly { text: string }[]): string {
  const limit = 12_000;
  let preview = '';
  for (let i = 0; i < messages.length; i++) {
    if (i > 0) preview += '\n';
    const room = limit - preview.length;
    if (!room) break;
    const text = messages[i]!.text;
    if (text.length >= room) {
      const splitPair =
        isHighSurrogate(text.charCodeAt(room - 1)) && isLowSurrogate(text.charCodeAt(room));
      return preview + text.slice(0, room - Number(splitPair));
    }
    preview += text;
  }
  return preview;
}
