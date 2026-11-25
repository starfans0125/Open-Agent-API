import type { ResourceLink } from '@modelcontextprotocol/server';
import { faultOf } from '../core/util.js';

export const wrapMcp = <T extends Record<string, unknown>>(
  operation: () => Promise<T>,
  resources?: (result: T) => ResourceLink[],
) =>
  operation()
    .then((result) => {
      const text = JSON.stringify(result);
      if (Buffer.byteLength(text) <= 24000)
        return {
          structuredContent: result,
          content: [{ type: 'text' as const, text }, ...(resources?.(result) ?? [])],
        };
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              truncated: true,
              preview: text.slice(0, 23000),
              message: 'Fetch a specific response or use a smaller list limit.',
            }),
          },
        ],
      };
    })
    .catch((error) => ({
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: { code: faultOf(error).code, message: faultOf(error).message },
          }),
        },
      ],
    }));
