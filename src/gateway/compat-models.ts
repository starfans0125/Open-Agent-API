/**
 * Model objects of the three listing protocols. An agent is a "model" to every client; the shape is
 * chosen by the request: `x-goog-api-client` (Google SDKs), `anthropic-version` (Anthropic SDKs),
 * otherwise OpenAI's Model object. Kept free of imports so the protocol files can share it.
 */

export const openaiModel = (a: { id: string }) => ({
  id: a.id,
  object: 'model',
  created: 0,
  owned_by: 'open-agent-api',
});

type AliasableModel = {
  id: string;
  model_policy?: unknown;
  orchestration?: unknown;
  routes?: readonly { id: string }[];
};
const semanticAliases = ['fast', 'best', 'eco'];

export function modelAliases<T extends AliasableModel>(agents: readonly T[]): T[] {
  return agents.flatMap((agent) =>
    !agent.model_policy && !agent.orchestration
      ? [agent]
      : [
          agent,
          ...new Set([...semanticAliases, ...(agent.routes ?? []).map((route) => route.id)]),
        ].map((item) =>
          typeof item === 'string' ? { ...agent, id: `${agent.id}@${item}` } : item,
        ),
  );
}

/** Only the requested visible agent can own this alias: published agent IDs do not contain '@'. */
export function findModelAlias<T extends AliasableModel>(
  agents: readonly T[],
  id: string,
): T | undefined {
  const separator = id.indexOf('@');
  if (separator === -1) return agents.find((row) => row.id === id);
  const base = id.slice(0, separator),
    name = id.slice(separator + 1);
  const agent = agents.find(
    (row) =>
      row.id === base &&
      (row.model_policy || row.orchestration) &&
      (semanticAliases.includes(name) || row.routes?.some((r) => r.id === name)),
  );
  return agent && { ...agent, id };
}

/** Anthropic ModelInfo: no release date, so `created_at` is the epoch (the field description allows it). */
export const claudeModelInfo = (a: { id: string }): Record<string, unknown> => ({
  type: 'model',
  id: a.id,
  display_name: a.id,
  created_at: '1970-01-01T00:00:00Z',
  capabilities: null,
  deprecated_at: null,
  lifecycle: 'active',
  line: null,
  max_input_tokens: null,
  max_tokens: null,
  retires_at: null,
});
