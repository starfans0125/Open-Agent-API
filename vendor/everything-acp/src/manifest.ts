import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { httpUrlSchema, linksSchema, recipeFields } from './recipe-schema.js';
import { jsonlFields } from './jsonl-schema.js';
import { canonicalize, dotPathSchema, validateJson, validateTemplate, validateStringTemplate } from './syntax.js';
import { readRegularJson } from './file-integrity.js';

const command = z.string().min(1);
const env = z.record(z.string(), z.string()).default({});
const httpUrl = httpUrlSchema;
const base = {
  schemaVersion: z.literal(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$(?![\s\S])/),
  name: z.string().min(1),
  description: z.string().default(''),
  source: z.string().optional(),
  status: z.enum(['ready', 'draft']).default('ready'),
  timeoutMs: z.number().int().min(100).max(3_600_000).default(120_000),
  maxOutputBytes: z.number().int().min(1024).max(100_000_000).default(4_000_000),
  maxHistoryBytes: z.number().int().min(1024).max(100_000_000).default(1_000_000),
  links: linksSchema.optional(),
};
const selector = z.object({
  role: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  identifier: z.string().optional(),
  index: z.number().int().min(0).optional(),
}).strict().refine(s => s.role || s.title || s.description || s.identifier, 'Specify an accessibility attribute');

export const manifestSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('jsonl'), ...jsonlFields }).strict(),
  z.object({ ...base, type: z.literal('recipe'), ...recipeFields }).strict(),
  z.object({ ...base, type: z.literal('module'), module: z.string().min(1),
    options: z.record(z.string(), z.unknown()).default({}),
  }).strict(),
  z.object({ ...base, type: z.literal('command'), command, args: z.array(z.string()).default([]), env,
    input: z.enum(['stdin', 'argument']).default('stdin'),
    output: z.enum(['text', 'json', 'ndjson']).default('text'),
    textPath: dotPathSchema.optional(),
    history: z.enum(['replay', 'none']).default('replay'),
  }).strict(),
  z.object({ ...base, type: z.literal('claude'), command: command.default('claude'),
    args: z.array(z.string()).default([]), env,
    maxBudgetUsd: z.number().positive().default(1),
    maxTurns: z.number().int().positive().max(100).default(10),
  }).strict(),
  z.object({ ...base, type: z.literal('acp'), command, args: z.array(z.string()).default([]), env,
  }).strict(),
  z.object({ ...base, type: z.literal('http'), url: httpUrl, model: z.string().min(1),
    apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$(?![\s\S])/).optional(),
    stream: z.boolean().default(true),
    headers: z.record(z.string(), z.string()).default({}),
  }).strict(),
  z.object({ ...base, type: z.literal('pty'), command, args: z.array(z.string()).default([]), env,
    readyPattern: z.string().min(1), donePattern: z.string().min(1),
    failurePattern: z.string().min(1).optional(), submit: z.string().default('\r'), inputEcho: z.enum(['auto', 'none']).default('auto'),
  }).strict(),
  z.object({ ...base, type: z.literal('browser'), url: httpUrl,
    inputSelector: z.string().min(1), responseSelector: z.string().min(1),
    submitSelector: z.string().min(1).optional(),
    doneSelector: z.string().min(1), stopSelector: z.string().min(1).optional(),
    newSessionSelector: z.string().min(1).optional(),
    channel: z.enum(['chromium', 'chrome', 'msedge']).default('chrome'),
    headless: z.boolean().default(false),
    storageStatePath: z.string().optional(),
  }).strict(),
  z.object({ ...base, type: z.literal('desktop'), bundleId: z.string().min(1),
    input: selector, submit: selector, response: selector, done: selector,
    stop: selector.optional(), newSession: selector,
    helperPath: z.string().optional(),
  }).strict(),
]);

export type Manifest = z.infer<typeof manifestSchema>;
export type ManifestOf<T extends Manifest['type']> = Extract<Manifest, { type: T }>;
export type AXSelector = z.infer<typeof selector>;

export function parseManifest(value: unknown): Manifest {
  validateJson(value);
  const parsed = manifestSchema.parse(value);
  if (parsed.type === 'command' && parsed.input === 'argument' && !parsed.args.some(a => a.includes('{prompt}'))) {
    throw new Error('Argument input requires a {prompt} placeholder in args.');
  }
  if (parsed.type === 'pty') {
    for (const pattern of [parsed.readyPattern, parsed.donePattern, parsed.failurePattern]) {
      if (pattern) new RegExp(pattern);
    }
  }
  if (parsed.type === 'http' && Object.keys(parsed.headers).some(key => /^(authorization|cookie|x-api-key|api-key)$/i.test(key))) {
    throw new Error('Credentials must use apiKeyEnv, not literal HTTP headers.');
  }
  if (parsed.type === 'recipe') {
    if (parsed.response.textPath === undefined && !parsed.response.delegate) throw new Error('Recipe requires a textPath or delegation mapping.');
    for (const step of [parsed.open?.request, parsed.request, parsed.poll?.request, parsed.cancel, parsed.close]) {
      if (step && (!step.path.startsWith('/') || step.path.startsWith('//') || step.path.includes('#'))) throw new Error('Recipe paths must be absolute paths within the configured origin.');
      if (step) { validateTemplate(step.body); validateStringTemplate(step.path); step.args.forEach(validateStringTemplate); }
    }
    if (parsed.transport.kind === 'command') parsed.transport.args.forEach(validateStringTemplate);
    if (parsed.transport.kind === 'http' && Object.keys(parsed.transport.headers).some(key => /^(authorization|cookie|x-api-key|api-key)$/i.test(key))) throw new Error('Recipe credentials must use transport.auth.env.');
    if (parsed.poll && parsed.poll.request.method !== 'GET' && parsed.transport.kind === 'http') throw new Error('HTTP recipe polling must use GET; polling must not repeat writes.');
    if (parsed.poll && parsed.poll.done.some(status => parsed.poll!.failed.includes(status))) throw new Error('Job done and failed states must be disjoint.');
  }
  if (parsed.type === 'jsonl') {
    for (const template of [parsed.initialize?.message, parsed.request, parsed.cancel]) validateTemplate(template);
    if (Boolean(parsed.events.toolStart) !== Boolean(parsed.events.toolEnd)) throw new Error('Native tool mappings require both start and end rules.');
  }
  if (parsed.type === 'acp' && parsed.links) throw new Error('Native pass-through does not interpret peer calls. Use a recipe or module wrapper when adding link behavior.');
  return canonicalize(parsed);
}

export const MANIFEST_FILE_BYTES = 32_000_000;

export async function readManifestDocument(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return readRegularJson(await realpath(path),MANIFEST_FILE_BYTES,signal);
}

export async function readManifest(path: string, signal?: AbortSignal): Promise<Manifest> {
  return manifestAt(await readManifestDocument(path,signal), path);
}

/** Resolve assets from the same bytes the embedding host has already authenticated. */
export function manifestAt(value: unknown, path: string): Manifest {
  const config = parseManifest(value);
  const directory = dirname(resolve(path));
  if (config.type === 'module') config.module = resolve(directory, config.module);
  if (config.type === 'browser' && config.storageStatePath) config.storageStatePath = resolve(directory, config.storageStatePath);
  if (config.type === 'desktop' && config.helperPath) config.helperPath = resolve(directory, config.helperPath);
  if ('command' in config && config.command.startsWith('.')) config.command = resolve(directory, config.command);
  const packageArgument = (arg: string) => arg.replaceAll('{wrapper}', () => directory);
  if ('args' in config) config.args = config.args.map(packageArgument);
  if (config.type === 'recipe' && config.transport.kind === 'command') {
    if (config.transport.command.startsWith('.')) config.transport.command = resolve(directory, config.transport.command);
    config.transport.args = config.transport.args.map(packageArgument);
    for (const step of [config.open?.request, config.request, config.poll?.request, config.cancel, config.close]) {
      if (step) step.args = step.args.map(packageArgument);
    }
  }
  return config;
}
