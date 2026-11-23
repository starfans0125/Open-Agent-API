import { open, type FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { parseManifest, type Manifest } from './manifest.js';
import { recipeFields } from './recipe-schema.js';
import { pointerKeys, pointerSchema, select, SYNTAX_LIMITS, validateJson } from './syntax.js';

type ObjectValue = Record<string, any>;
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const pointer = (keys: string[]) => keys.length ? '/' + keys.map(key => key.replaceAll('~', '~0').replaceAll('/', '~1')).join('/') : '';
const requestNames = new Set(['prompt', 'message', 'input', 'query', 'question', 'task', 'text']);
const responseNames = new Set(['answer', 'reply', 'output', 'result', 'text', 'content', 'message']);
const scalarTypes = new Set(['string', 'number', 'integer', 'boolean', 'null']);
const complexKeywords = ['oneOf', 'anyOf', 'allOf', 'not', 'if', 'dependentRequired', 'dependentSchemas'];

// OpenAPI 3.0 uses nullable; 3.1 also permits a single type plus null.
function fieldType(schema: ObjectValue): unknown {
  if (Array.isArray(schema.type) && schema.type.length === 2 && schema.type.includes('null')) return schema.type.find(t => t !== 'null');
  return schema.type;
}

export interface OpenApiOptions {
  id: string; name: string; operation?: string; promptField?: string; replyPath?: string; baseUrl?: string;
  bindings?: Record<string, unknown>;
  job?: OpenApiJob;
}

// Job semantics come from an explicit owner-supplied contract, never example
// response values, Location headers or guessed endpoint names.
const jobSchema = z.object({
  bind: recipeFields.bind, poll: recipeFields.poll.unwrap(),
  response: z.object({ textPath: pointerSchema }).strict(), cancel: recipeFields.cancel,
}).strict();
export type OpenApiJob = z.input<typeof jobSchema>;

function parseJob(value: unknown) {
  validateJson(value, 'openapi_job');
  const job = jobSchema.parse(value);
  for (const step of [job.poll.request, job.cancel]) {
    if (!step) continue;
    if (step.args.length || step.body !== undefined) throw new Error('OpenAPI job monitor and cancellation use paths without argv or a request body; use a full recipe for other contracts.');
    const variables = [...step.path.matchAll(/\{\{([^{}]+)\}\}/g)].map(match => match[1]!);
    if (!variables.length || variables.some(v => !v.startsWith('state.') || !Object.hasOwn(job.bind, v.slice(6)))) throw new Error('Each job poll/cancel path must reference the current submission using declared {{state.name}} bindings.');
    if (step.path.includes('\\')) throw new Error('Job paths must stay on the configured HTTP origin.');
  }
  return job;
}

export function describeOpenApi(value: unknown): Array<{ operation: string; method: string; path: string }> {
  const document = object(value);
  if (typeof document.openapi !== 'string' || !document.openapi.startsWith('3.')) throw new Error('Not an OpenAPI 3 JSON document.');
  return Object.entries(object(document.paths)).flatMap(([path, raw]) => {
    const item = object(raw);
    return ['post', 'put', 'patch', 'get', 'delete'].filter(method => item[method]).map(method => ({
      operation: String(item[method].operationId ?? `${method.toUpperCase()} ${path}`), method: method.toUpperCase(), path,
    }));
  });
}

const documentLimit = 2_000_000;
export interface OpenApiIdentity { sha256: string; bytes: number }

async function decodeDocument(chunks: AsyncIterable<Uint8Array>, expected?: string): Promise<{value:unknown; identity:OpenApiIdentity}> {
  const hash = createHash('sha256'), decoder = new TextDecoder('utf-8',{fatal:true});
  let bytes = 0, text = '';
  const decode = (chunk?: Uint8Array) => {
    try { return decoder.decode(chunk,{stream:chunk !== undefined}); }
    catch { throw new Error('OpenAPI document requires valid UTF-8.'); }
  };
  for await (const chunk of chunks) {
    bytes += chunk.byteLength;
    if (bytes > documentLimit) throw new Error('OpenAPI document exceeds 2 MB.');
    hash.update(chunk); text += decode(chunk);
  }
  text += decode();
  const identity = {sha256:hash.digest('hex'),bytes};
  if (expected && identity.sha256 !== expected.toLowerCase()) throw new Error('OpenAPI document SHA-256 does not match the requested digest.');
  try { return {value:JSON.parse(text),identity}; }
  catch { throw new Error('OpenAPI document is not valid JSON.'); }
}

async function* fileBytes(handle: FileHandle, initialSize: number) {
  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, initialSize + 1));
  let size = 0;
  while (true) {
    const {bytesRead} = await handle.read(chunk,0,Math.min(chunk.length,initialSize + 1 - size),null);
    if (!bytesRead) break;
    size += bytesRead;
    if (size > initialSize) throw new Error('OpenAPI document changed during inspection.');
    yield chunk.subarray(0,bytesRead);
  }
  if (size !== initialSize) throw new Error('OpenAPI document changed during inspection.');
}

export async function loadOpenApi(target: string, expected?: string) {
  if (expected !== undefined && (expected.length !== 64 || /[^0-9a-f]/i.test(expected))) throw new Error('Expected a 64-digit hexadecimal OpenAPI SHA-256 digest.');
  if (!/^https?:\/\//i.test(target)) {
    const handle = await open(target,constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error('OpenAPI input must be a regular file.');
      if (info.size > documentLimit) throw new Error('OpenAPI document exceeds 2 MB.');
      return await decodeDocument(fileBytes(handle,info.size),expected);
    } finally { await handle.close(); }
  }
  const url = new URL(target);
  if (url.username || url.password) throw new Error('OpenAPI URLs may not contain credentials.');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`OpenAPI retrieval returned HTTP ${response.status}.`);
  }
  if (!response.body) throw new Error('OpenAPI endpoint returned no document.');
  return decodeDocument(response.body,expected);
}

export async function readOpenApi(target: string): Promise<unknown> {
  return (await loadOpenApi(target)).value;
}

export function importOpenApi(value: unknown, source: string, options: OpenApiOptions): Manifest {
  validateJson(value, 'openapi');
  const document = object(value);
  if (typeof document.openapi !== 'string' || !document.openapi.startsWith('3.')) throw new Error('Import requires an OpenAPI 3.x JSON document.');
  let visited = 0;
  function deref(value: unknown, seen = new Set<string>()): ObjectValue {
    if (++visited > SYNTAX_LIMITS.nodes) throw new Error('Expanded OpenAPI document exceeds the node limit.');
    const schema = object(value);
    if (typeof schema.$ref !== 'string') return schema;
    if (!schema.$ref.startsWith('#/')) throw new Error('Only local OpenAPI references are supported; external references are not fetched.');
    if (Object.keys(schema).some(key => !['$ref', 'title', 'summary', 'description', 'example', 'examples'].includes(key))) throw new Error('OpenAPI references with sibling constraints require an explicit recipe.');
    if (seen.has(schema.$ref) || seen.size > 16) throw new Error('OpenAPI contains a cyclic or excessively deep reference.');
    seen.add(schema.$ref);
    const resolved = select(document, schema.$ref.slice(1));
    if (resolved === undefined) throw new Error('OpenAPI contains a missing local reference.');
    return deref(resolved, seen);
  }
  const operations: Array<{ path: string; method: string; item: ObjectValue; operation: ObjectValue }> = [];
  for (const [path, raw] of Object.entries(object(document.paths))) {
    const item = deref(raw);
    for (const method of ['post', 'put', 'patch']) {
      const operation = object(item[method]);
      if (!operation.requestBody) continue;
      if (options.operation ? operation.operationId === options.operation || `${method.toUpperCase()} ${path}` === options.operation : method === 'post') operations.push({ path, method, item, operation });
    }
  }
  if (operations.length !== 1) throw new Error(`Found ${operations.length} candidate operations. Select --operation from: ${describeOpenApi(document).map(operation => operation.operation).join(', ')}`);
  const selected = operations[0]!;
  if (selected.path.includes('{')) throw new Error('This operation requires URL path parameters; use an explicit recipe to map them.');
  const parameters = [...(selected.item.parameters ?? []), ...(selected.operation.parameters ?? [])].map((item: unknown) => deref(item));
  if (parameters.some((item: ObjectValue) => item.required)) throw new Error('This operation has required parameters outside its JSON body; use an explicit recipe.');
  const server = options.baseUrl ?? selected.operation.servers?.[0]?.url ?? selected.item.servers?.[0]?.url ?? document.servers?.[0]?.url;
  if (typeof server !== 'string') throw new Error('OpenAPI does not declare a server URL; provide --base-url.');
  const baseUrl = new URL(server, /^https?:\/\//.test(source) ? source : undefined);
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || server.includes('{')) throw new Error('OpenAPI server URL must resolve to HTTP(S), without credentials or variables.');
  const inputSchema = deref(object(deref(selected.operation.requestBody).content)['application/json']?.schema);
  const successes = Object.entries(object(selected.operation.responses)).filter(([code]) => /^(?:2\d\d|2XX)$/i.test(code));
  if (!successes.length) throw new Error('OpenAPI operation needs a declared success response.');
  if (options.job === undefined && successes.some(([code]) => code === '202' || code.toUpperCase() === '2XX')) {
    throw new Error('This operation can return HTTP 202 Accepted. Supply --job <file> or an explicit polling recipe; a job ID is not the final answer.');
  }
  if (options.job !== undefined && options.replyPath !== undefined) throw new Error('Specify the final response.textPath in --job, not a separate --reply-path.');
  const job = options.job === undefined ? undefined : parseJob(options.job);
  const fixed = new Map<string, unknown>(), include = new Set<string>(), used = new Set<string>();
  function includePath(path: string) {
    const keys = pointerKeys(path);
    if (keys.length > 12) throw new Error('OpenAPI request field is too deeply nested.');
    for (let i = 0; i <= keys.length; i++) include.add(pointer(keys.slice(0, i)));
  }
  if (options.bindings !== undefined) {
    validateJson(options.bindings, 'openapi_bindings');
    if (!options.bindings || typeof options.bindings !== 'object' || Array.isArray(options.bindings)) throw new Error('--bind requires a JSON object keyed by request field pointers.');
    for (const [path, literal] of Object.entries(options.bindings)) {
      if (literal !== null && typeof literal === 'object') throw new Error(`Binding ${path} must be a JSON scalar. Use an explicit recipe for arrays or objects.`);
      includePath(path); fixed.set(path, literal);
    }
  }
  function leaves(raw: unknown, direction: 'request' | 'response', path: string[] = [], depth = 0): string[][] {
    if (depth > 12) throw new Error('OpenAPI schema is too deeply nested.');
    const schema = deref(raw);
    if (direction === 'request' ? schema.readOnly === true : schema.writeOnly === true) return [];
    if (direction === 'request' ? fieldType(schema) === 'string' && !schema.enum && !Object.hasOwn(schema, 'const') :
      ['string', 'number', 'integer', 'boolean'].includes(schema.type) && !schema.enum) return [path];
    return Object.entries(object(schema.properties)).flatMap(([key, value]) => leaves(value, direction, [...path, key], depth + 1));
  }
  const inputs = leaves(inputSchema, 'request');
  const inputCandidates = inputs.filter(path => requestNames.has(path.at(-1)?.toLowerCase() ?? ''));
  const input = options.promptField ?? (inputCandidates.length === 1 ? pointer(inputCandidates[0]!) : inputs.length === 1 ? pointer(inputs[0]!) : undefined);
  if (input === undefined || !inputs.some(path => pointer(path) === input)) throw new Error('Cannot identify a writable string prompt field. Provide --prompt-field /json/pointer or an explicit recipe.');
  if (fixed.has(input)) throw new Error(`Cannot bind the dynamic prompt field ${input || '(root)'}.`);
  includePath(input);
  function immediateResult() {
    const shapes = successes.map(([, raw]) => {
      const schema = deref(object(deref(raw).content)['application/json']?.schema);
      return new Set(leaves(schema, 'response').map(pointer));
    });
    const common = [...shapes[0]!].filter(path => shapes.every(shape => shape.has(path)));
    const named = common.filter(path => responseNames.has(pointerKeys(path).at(-1)?.toLowerCase() ?? ''));
    // A lone shared metadata field (e.g. id) is not a fallback for divergent answers.
    const output = options.replyPath ?? (named.length === 1 ? named[0] : shapes.every(shape => shape.size === 1) ? common[0] : undefined);
    if (output === undefined || !common.includes(output)) throw new Error(
      `Cannot unambiguously identify an answer field shared by all success responses (${successes.map(([code]) => code).join(', ')}). Supply a common --reply-path, or map these responses explicitly with an adapter.`);
    return { response: { textPath: output } };
  }
  function checkLiteral(raw: unknown, literal: unknown, path: string[], depth = 0): unknown {
    if (depth > 12) throw new Error('OpenAPI literal is too deeply nested.');
    const schema = deref(raw), at = pointer(path);
    if (schema.readOnly === true) throw new Error(`Cannot send read-only request field ${at}.`);
    if (schema.format === 'password') throw new Error(`Do not store a password as a fixed request field at ${at}.`);
    if (complexKeywords.some(key => Object.hasOwn(schema, key))) throw new Error(`Complex literal schema at ${at} requires an explicit recipe.`);
    const type = Array.isArray(literal) ? 'array' : literal === null ? 'null' : typeof literal;
    const declared = fieldType(schema);
    const nullable = schema.nullable === true || (Array.isArray(schema.type) && schema.type.includes('null'));
    if (declared !== undefined && type !== declared && !(declared === 'integer' && Number.isSafeInteger(literal)) &&
      !(literal === null && nullable)) throw new Error(`Invalid fixed value for ${at}: expected ${schema.type}.`);
    if ((Array.isArray(schema.enum) && !schema.enum.some((v: unknown) => isDeepStrictEqual(v, literal))) ||
      (Object.hasOwn(schema, 'const') && !isDeepStrictEqual(schema.const, literal))) throw new Error(`Fixed value for ${at} does not match its enum or const.`);
    if (Array.isArray(literal)) literal.forEach((v,i) => checkLiteral(schema.items, v, [...path, String(i)], depth + 1));
    else if (literal && typeof literal === 'object') {
      const properties = object(schema.properties);
      for (const [key, v] of Object.entries(literal)) {
        const child = [...path, key]; pointerKeys(pointer(child));
        if (key === '$eacp') throw new Error(`Reserved template key in OpenAPI literal at ${pointer(child)}.`);
        if (!Object.hasOwn(properties, key) && schema.additionalProperties === false) throw new Error(`Undeclared field in default at ${pointer(child)}.`);
        checkLiteral(Object.hasOwn(properties, key) ? properties[key] : schema.additionalProperties, v, child, depth + 1);
      }
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(literal, key) && deref(properties[key]).readOnly !== true) throw new Error(`Default is missing required field ${pointer([...path, key])}.`);
      }
    }
    return literal;
  }
  function build(raw: unknown, path: string[] = [], depth = 0): unknown {
    if (depth > 12) throw new Error('OpenAPI schema is too deeply nested.');
    const schema = deref(raw), at = pointer(path);
    if (complexKeywords.some(key => Object.hasOwn(schema, key))) throw new Error(`Complex request schema at ${at || '(root)'} needs an explicit recipe.`);
    if (at === input) return { $eacp: 'prompt' };
    if (fixed.has(at)) {
      const type = fieldType(schema);
      if (typeof type !== 'string' || !scalarTypes.has(type)) throw new Error(`Binding ${at} needs a declared scalar schema.`);
      used.add(at);
      return checkLiteral(schema, fixed.get(at), path);
    }
    if (!include.has(at) && Object.hasOwn(schema, 'default')) return checkLiteral(schema, schema.default, path);
    const properties = object(schema.properties);
    if (schema.type === 'object' || Object.keys(properties).length) {
      for (const key of schema.required ?? []) if (!Object.hasOwn(properties, key)) throw new Error(`Required field ${pointer([...path, key])} has no declared property schema. Use an explicit recipe.`);
      const result: ObjectValue = Object.create(null);
      for (const [key, value] of Object.entries(properties)) {
        const childPath = [...path, key];
        if (!include.has(pointer(childPath)) && !schema.required?.includes(key)) continue;
        if (deref(value).readOnly === true) continue;
        pointerKeys(pointer(childPath));
        if (key === '$eacp') throw new Error(`Reserved template key in request property ${pointer(childPath)}.`);
        result[key] = build(value, childPath, depth + 1);
      }
      return result;
    }
    throw new Error(`Required field ${at} has no usable default. Supply it with --bind or use an explicit recipe; examples are not request values.`);
  }
  const body = build(inputSchema);
  for (const path of fixed.keys()) if (!used.has(path)) throw new Error(`Binding ${path} is not a declared writable request field.`);
  const security = selected.operation.security ?? document.security;
  let auth: unknown;
  if (Array.isArray(security) && security.length) {
    if (security.length !== 1 || Object.keys(object(security[0])).length !== 1) throw new Error('Complex OpenAPI security needs an explicit recipe.');
    const key = Object.keys(security[0])[0]!;
    const scheme = deref(document.components?.securitySchemes?.[key]);
    if (scheme.type === 'http' && scheme.scheme === 'bearer') auth = { env: 'EACP_API_KEY', header: 'Authorization', prefix: 'Bearer ' };
    else if (scheme.type === 'apiKey' && scheme.in === 'header') auth = { env: 'EACP_API_KEY', header: scheme.name, prefix: '' };
    else throw new Error('This OpenAPI authentication scheme needs an explicit recipe.');
  }
  const path = baseUrl.pathname.replace(/\/$/, '') + selected.path;
  return parseManifest({ schemaVersion: 1, id: options.id, name: options.name, source, type: 'recipe', status: 'ready',
    description: String(selected.operation.summary ?? document.info?.description ?? '').slice(0, 2000),
    transport: { kind: 'http', baseUrl: baseUrl.origin, ...(auth ? { auth } : {}) },
    request: { method: selected.method.toUpperCase(), path, body }, ...(job ?? immediateResult()),
  });
}
