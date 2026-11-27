import type { AgentDefinition, ToolBinding } from '../core/contracts.js';
import { GRAPH_LIMITS } from '../core/limits.js';
import { Fault } from '../core/util.js';

export function parseToolArguments(name: string, raw: string): Record<string, unknown> {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
    return { value: parsed };
  } catch {
    throw new Fault(
      'invalid_model_result',
      `Model returned invalid JSON arguments for tool ${name}.`,
      502,
    );
  }
}

export const graphTool = {
  name: 'execute_graph',
  description:
    'Execute an explicit dependency graph of registered tools (OAA-VM v2). Independent read operations run concurrently. Supports {"$ref":"stepId#/field","$default":val}, {"$template":"{{stepId#/field}}"}, {"$expr":"stepId#/n > 0"}, virtual zero-RPC tool "$transform", whole-step "when", bounded parallel map "foreach" ({"$ref":"s1#/items","as":"row","max_items":16,"where":{"$expr":"row.enabled"}}), and read-only "fallback". Optional foreach.where selects items before dispatch, retaining their source indices. Optional "output" projects the result after the graph finishes. Omit output to return the full step-result map. Never use tools outside the registered tool list.',
  parameters: {
    type: 'object',
    properties: {
      output: {
        description: 'Optional final value or reference projection; does not prune steps.',
      },
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: GRAPH_LIMITS.adHocSteps,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            tool: { type: 'string' },
            arguments: { type: 'object' },
            depends_on: { type: 'array', items: { type: 'string' } },
            when: {},
            retry: {
              type: 'object',
              description:
                'Retry a failed read or idempotent tool call. attempts = extra tries (1-3).',
              properties: {
                attempts: { type: 'integer', minimum: 1, maximum: 3 },
                backoff_ms: { type: 'integer', minimum: 0, maximum: 5000 },
              },
              required: ['attempts'],
              additionalProperties: false,
            },
            timeout_ms: {
              type: 'integer',
              minimum: 100,
              maximum: 600000,
              description: 'Per-attempt time limit for a read or idempotent tool call.',
            },
            foreach: {
              type: 'object',
              properties: {
                $ref: { type: 'string' },
                as: { type: 'string' },
                max_items: { type: 'integer', minimum: 1, maximum: GRAPH_LIMITS.foreachItems },
                where: {
                  description:
                    'Optional per-item predicate in the loop scope; max_items still applies to the original array.',
                },
              },
              required: ['$ref'],
              additionalProperties: false,
            },
            fallback: {
              type: 'object',
              properties: {
                tool: { type: 'string' },
                arguments: { type: 'object' },
                value: {},
              },
              additionalProperties: false,
            },
          },
          required: ['id', 'tool', 'arguments'],
          additionalProperties: false,
        },
      },
    },
    required: ['steps'],
    additionalProperties: false,
  },
};

export const delegateInputSchema = {
  type: 'object',
  properties: {
    task: {
      type: 'string',
      minLength: 1,
      maxLength: 100_000,
      description: 'Task instructions for the delegated sub-agent.',
    },
    model: {
      type: 'string',
      maxLength: 200,
      description: 'Optional route or semantic profile override.',
    },
  },
  required: ['task'],
  additionalProperties: false,
};

export type ModelToolDefinition = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};
/** Preserve request serialization: a changed schema cannot prove an older native prefix. */
export function sameModelTool(a: ModelToolDefinition, b: ModelToolDefinition): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    (a.parameters === b.parameters || JSON.stringify(a.parameters) === JSON.stringify(b.parameters))
  );
}
export const modelToolDefinition = (t: ToolBinding): ModelToolDefinition => ({
  name: t.name,
  description: t.capability.description,
  parameters: t.capability.inputSchema,
});

export function buildToolDefs(
  agent: AgentDefinition,
  declarations?: readonly ModelToolDefinition[],
) {
  const toolDefs = declarations ? [...declarations] : agent.tools.map(modelToolDefinition);
  const availableNames = new Set<string>([
    ...toolDefs.map((t) => t.name),
    ...(agent.delegates ?? []).map((d) => d.name),
  ]);
  for (const d of agent.delegates ?? []) {
    toolDefs.push({
      name: d.name,
      description: d.description || `Delegate sub-task to agent ${d.agent}`,
      parameters: delegateInputSchema,
    });
  }
  for (const wf of agent.workflows ?? []) {
    const stepToolsAvailable = wf.steps.every((s) => {
      const toolName = String((s as { tool?: unknown }).tool ?? '');
      return toolName === '$transform' || availableNames.has(toolName);
    });
    if (stepToolsAvailable) {
      toolDefs.push({
        name: wf.name,
        description: wf.description || `Execute compiled workflow macro ${wf.name}`,
        parameters: wf.inputSchema,
      });
      availableNames.add(wf.name);
    }
  }
  if (agent.allowGraph && toolDefs.length) toolDefs.push(graphTool);
  return toolDefs;
}
