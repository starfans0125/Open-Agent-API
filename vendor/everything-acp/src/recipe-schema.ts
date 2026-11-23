import { z } from 'zod';
import { validExpectedAgent } from './handshake.js';
import { pointerSchema } from './syntax.js';

export const httpUrlSchema = z.url().refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}, 'Use an HTTP(S) URL without embedded credentials');

const auth = z.object({
  env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$(?![\s\S])/),
  header: z.string().min(1).default('Authorization'),
  prefix: z.string().default('Bearer '),
}).strict();

const request = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
  path: z.string().default('/'),
  args: z.array(z.string()).default([]),
  body: z.unknown().optional(),
}).strict();

const bindings = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$(?![\s\S])/), pointerSchema).default({});

export const recipeFields = {
  transport: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('http'), baseUrl: httpUrlSchema,
      headers: z.record(z.string(), z.string()).default({}), auth: auth.optional(),
    }).strict(),
    z.object({ kind: z.literal('command'), command: z.string().min(1),
      args: z.array(z.string()).default([]), env: z.record(z.string(), z.string()).default({}),
    }).strict(),
  ]),
  open: z.object({ request, bind: bindings }).strict().optional(),
  request,
  bind: bindings,
  poll: z.object({ request, statusPath: pointerSchema,
    done: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1),
    failed: z.array(z.union([z.string(), z.number(), z.boolean()])).default([]),
    intervalMs: z.number().int().min(10).max(60_000).default(250),
  }).strict().optional(),
  response: z.object({
    textPath: pointerSchema.optional(),
    delegate: z.object({ peerPath: pointerSchema, promptPath: pointerSchema }).strict().optional(),
  }).strict(),
  cancel: request.optional(),
  close: request.optional(),
};

export const peerSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$(?![\s\S])/),
  description: z.string().max(2000).default(''),
  url: httpUrlSchema,
  expectAgent: z.string().min(1).max(4096).refine(validExpectedAgent,'Expected a nonblank name of at most 4096 UTF-8 bytes.').optional(),
  tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$(?![\s\S])/).default('EACP_TOKEN'),
}).strict();

export const linksSchema = z.object({
  peers: z.array(peerSchema).min(1).max(32),
  mode: z.enum(['auto', 'text', 'mapped']).default('auto'),
  resultMode: z.enum(['continue', 'passthrough']).default('continue'),
  maxCalls: z.number().int().min(1).max(16).default(4),
  maxHops: z.number().int().min(1).max(8).default(4),
}).strict().refine(config => new Set(config.peers.map(peer => peer.id)).size === config.peers.length, 'Peer IDs must be unique');

export type Peer = z.infer<typeof peerSchema>;
export type Links = z.infer<typeof linksSchema>;
export type RecipeRequest = z.infer<typeof request>;
