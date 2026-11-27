import path from 'node:path';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import {
  agentSchema,
  bundleSchema,
  type AgentBundle,
  type AgentDefinition,
  bindingSchema,
} from '../core/contracts.js';
import { Fault, readBounded, relativeName, sha, writePrivate } from '../core/util.js';
import {
  bundleBuildOrder,
  bundleDigest,
  matchesBundleDigest,
  type BundleOrder,
} from '../core/bundle-digest.js';
import { JsonSchemas } from '../core/schemas.js';
import { readOaaSourceFile } from './source.js';
import { BUNDLE_LIMITS, DEFAULT_LOCAL_FILE_BYTES } from '../core/limits.js';
import { chargeJson, JsonByteBudget } from '../core/bounded-json.js';
import { SKILL_ENTRY_FILE } from '../core/skill-files.js';
import { compileOaaLang } from './lang.js';
import { validateWorkflows } from './graph.js';
import { validateSkillExports } from './skill-exports.js';
import { builtin, builtinNames, type BuiltinToolName } from '../core/builtins.js';

export { builtin } from '../core/builtins.js';

const schemas = new JsonSchemas();
const decodedLimit = () => new Fault('bundle_too_large', 'Decoded bundle exceeds 8 MiB.', 413);
const serializedLimit = () => new Fault('bundle_too_large', 'Bundle exceeds 12 MiB.', 413);
const fileCountLimit = () => new Fault('bundle_too_large', 'Too many selected files.');

const forbiddenName =
  /(^|\/)(?:\.env(?:\..*)?|\.git|node_modules|auth\.json|credentials[^/]*|[^/]*\.(?:pem|key|p12|pfx)|id_rsa|id_ed25519)(\/|$)/i;
const secretPattern =
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:sk-(?:proj-|ant-|oaa-)?[A-Za-z0-9_-]{24,}|oaa_[A-Za-z0-9_-]{32,}|AKIA[A-Z0-9]{16})\b/;
export function assertPublishableMetadata(value: unknown): void {
  const blocked = () =>
    new Fault(
      'secret_in_bundle',
      'Possible credential in public capability metadata; publication refused.',
    );
  const credential =
    /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret)$/i;
  const visit = (node: unknown, credentialField = false, depth = 0): void => {
    if (depth > BUNDLE_LIMITS.metadataDepth)
      throw new Fault(
        'metadata_too_deep',
        'Capability metadata exceeds the supported nesting depth.',
      );
    if (typeof node === 'string') {
      if (secretPattern.test(node) || /\bBearer\s+[A-Za-z0-9._-]{16,}/i.test(node)) throw blocked();
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, credentialField, depth + 1);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, item] of Object.entries(node)) {
      if (
        (credential.test(key) && typeof item === 'string' && item.length) ||
        (credentialField &&
          ['default', 'const', 'example', 'examples', 'enum'].includes(key) &&
          item !== undefined &&
          item !== null &&
          item !== '' &&
          (!Array.isArray(item) || item.some((entry) => entry !== null && entry !== '')))
      )
        throw blocked();
      visit(item, credentialField || credential.test(key), depth + 1);
    }
  };
  visit(value);
}
function checkBundle(raw: unknown, creationOrder?: BundleOrder): AgentBundle {
  const bundle = bundleSchema.parse(raw);
  assertPublishableMetadata(bundle.agent);
  chargeJson(bundle, new JsonByteBudget(BUNDLE_LIMITS.serializedBytes, serializedLimit));
  const paths = new Set<string>();
  let remaining = BUNDLE_LIMITS.decodedBytes;
  for (const file of bundle.files) {
    relativeName(file.path);
    if (forbiddenName.test(file.path) || paths.has(file.path))
      throw new Fault('unsafe_bundle', `Forbidden or duplicate bundle path: ${file.path}`);
    paths.add(file.path);
    // One four-character group proves overflow at the boundary. A prefix alone can
    // refuse a file, never certify its encoding, checksum or content.
    const prefix = file.content.slice(0, 4 * (Math.floor(remaining / 3) + 1));
    const contents = Buffer.from(prefix, 'base64');
    if (contents.byteLength > remaining) throw decodedLimit();
    if (
      prefix.length !== file.content.length ||
      contents.toString('base64') !== file.content ||
      sha(contents) !== file.sha256
    )
      throw new Fault('bundle_integrity', `Invalid content digest: ${file.path}`);
    if (secretPattern.test(contents.toString('utf8')))
      throw new Fault('secret_in_bundle', `Possible secret in ${file.path}; publication refused.`);
    remaining -= contents.byteLength;
  }
  for (const s of bundle.agent.skills)
    if (!paths.has(s.path)) throw new Fault('missing_skill', `Missing skill: ${s.path}`);
  for (const t of bundle.agent.tools)
    if (t.handler.kind === 'script' && !paths.has(t.handler.path))
      throw new Fault('missing_script', `Missing script: ${t.handler.path}`);
  const { digest, ...content } = bundle;
  if (!creationOrder && !matchesBundleDigest(content, digest))
    throw new Fault('bundle_integrity', 'Bundle manifest digest does not match.');
  validateSkillExports(bundle, assertPublishableMetadata);
  for (const tool of bundle.agent.tools) schemas.compile(tool.capability.inputSchema);
  if (bundle.agent.workflows?.length) {
    validateWorkflows(bundle.agent, { schemas });
  }
  if (bundle.agent.outputSchema) schemas.compile(bundle.agent.outputSchema);
  if (creationOrder) bundle.digest = bundleDigest(content, creationOrder);
  return bundle;
}
export function validateBundle(raw: unknown): AgentBundle {
  return checkBundle(raw);
}
function assembleBundle(agent: AgentDefinition, files: AgentBundle['files'], order: BundleOrder) {
  return checkBundle(
    {
      format: 'oaa.bundle.v1',
      agent: agentSchema.parse(agent),
      files: [...files].sort((a, b) => order(a.path, b.path)),
      // Account for the final digest's wire size while validating the new content.
      digest: '0'.repeat(64),
    },
    order,
  );
}
export function makeBundle(agent: AgentDefinition, files: AgentBundle['files'] = []): AgentBundle {
  return assembleBundle(agent, files, bundleBuildOrder());
}

function importedSkillHeader(bytes: Buffer): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(bytes.toString('utf8'));
  if (!match) throw new Fault('invalid_skill', 'SKILL.md needs YAML frontmatter.');
  let meta: unknown;
  try {
    meta = parseYaml(match[1]!, { maxAliasCount: 20 });
  } catch {
    throw new Fault('invalid_skill', 'Invalid YAML frontmatter in SKILL.md.');
  }
  if (
    !meta ||
    typeof meta !== 'object' ||
    !('name' in meta) ||
    typeof meta.name !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(meta.name) ||
    !('description' in meta) ||
    typeof meta.description !== 'string'
  )
    throw new Fault('invalid_skill', 'Skill name and description are required.');
  return { name: meta.name, description: meta.description };
}

function bundleInputs(requiredFiles: number) {
  let extraSlots = BUNDLE_LIMITS.files - requiredFiles;
  if (extraSlots < 0) throw fileCountLimit();
  let remaining = BUNDLE_LIMITS.decodedBytes;
  async function read(root: string, name: string, fileLimit = DEFAULT_LOCAL_FILE_BYTES) {
    // A known breach of the individual limit retains the local reader's own error.
    const bytes = await readBounded(root, name, Math.min(remaining, fileLimit), (observed) =>
      observed > fileLimit ? undefined : decodedLimit(),
    );
    // Charge on capture, not on traversal or encoding: a skill's root can be listed last.
    remaining -= bytes.byteLength;
    return bytes;
  }
  return {
    declared: read,
    discovered(root: string, name: string) {
      // Directory assets cannot spend a slot reserved for another requested skill entry.
      if (!extraSlots) throw fileCountLimit();
      extraSlots--;
      return read(root, name);
    },
  };
}

export async function buildBundle(
  definitionPath: string,
  skills: string[] = [],
  bindings: string[] = [],
  legacyLocale?: string,
): Promise<AgentBundle> {
  const order = bundleBuildOrder(legacyLocale);
  const root = path.dirname(path.resolve(definitionPath));
  let agent: AgentDefinition;
  let selected: unknown;
  if (definitionPath.endsWith('.oaa')) {
    const compiled = compileOaaLang(await readOaaSourceFile(definitionPath));
    agent = compiled.agent;
    selected = compiled.files;
  } else {
    const raw = JSON.parse(await readFile(definitionPath, 'utf8')) as Record<string, unknown>;
    selected = raw.files ?? [];
    delete raw.files;
    if (Array.isArray(raw.tools))
      raw.tools = raw.tools.map((t) =>
        typeof t === 'string' && builtinNames.has(t) ? builtin(t as BuiltinToolName) : t,
      );
    if (!Array.isArray(selected) || selected.some((x) => typeof x !== 'string'))
      throw new Fault('invalid_manifest', 'files must be an explicit list of relative paths.');
    agent = agentSchema.parse(raw);
  }
  if (!Array.isArray(selected) || selected.some((x) => typeof x !== 'string'))
    throw new Fault('invalid_manifest', 'files must be an explicit list of relative paths.');
  const inputs = bundleInputs(selected.length + skills.length);
  const skillDirs = [...skills];
  for (const selected of bindings) {
    const absolute = path.resolve(selected);
    const contents = await readBounded(path.dirname(absolute), path.basename(absolute), 1_000_000);
    agent.tools.push(bindingSchema.parse(JSON.parse(contents.toString('utf8'))));
  }
  const files: AgentBundle['files'] = [];
  for (const name of selected as string[]) {
    const bytes = await inputs.declared(root, relativeName(name));
    files.push({ path: name, content: bytes.toString('base64'), sha256: sha(bytes) });
  }
  for (const dir of skillDirs) {
    const skillRoot = await realpath(dir);
    const entryBytes = await inputs.declared(skillRoot, SKILL_ENTRY_FILE, 200_000);
    const meta = importedSkillHeader(entryBytes);
    const prefix = `skills/${meta.name}`,
      entryPath = `${prefix}/${SKILL_ENTRY_FILE}`;
    agent.skills.push({ ...meta, path: entryPath });
    async function walk(rel: string): Promise<void> {
      const entries = await readdir(path.join(skillRoot, rel), { withFileTypes: true });
      if (rel === '') {
        // An entry supplied by a different bundle input cannot stand in for this import.
        const listedEntry = entries.find((entry) => entry.name === SKILL_ENTRY_FILE);
        if (!listedEntry) throw new Fault('missing_skill', `Missing skill: ${entryPath}`);
        if (!listedEntry.isFile())
          throw new Fault('unsafe_bundle', 'Selected SKILL.md is no longer a regular file.');
      }
      for (const entry of entries) {
        const name = path.posix.join(rel, entry.name);
        if (entry.isSymbolicLink())
          throw new Fault('unsafe_bundle', `Skill symlinks are not distributed: ${name}`);
        if (forbiddenName.test(name))
          throw new Fault('unsafe_bundle', `Forbidden skill file: ${name}`);
        if (entry.isDirectory()) await walk(name);
        else if (entry.isFile()) {
          const data =
            name === SKILL_ENTRY_FILE ? entryBytes : await inputs.discovered(skillRoot, name);
          files.push({
            path: `${prefix}/${name}`,
            content: data.toString('base64'),
            sha256: sha(data),
          });
        } else throw new Fault('unsafe_bundle', 'Only regular files are publishable.');
      }
    }
    await walk('');
  }
  if (
    agent.skills.length &&
    !agent.tools.some((t) => t.handler.kind === 'builtin' && t.handler.name === 'read_skill')
  )
    agent.tools.push(builtin('read_skill'));
  return assembleBundle(agent, files, order);
}
export async function installBundle(root: string, raw: unknown): Promise<AgentBundle> {
  const bundle = validateBundle(raw);
  const dir = path.join(root, bundle.digest);
  for (const file of bundle.files) {
    try {
      await writePrivate(dir, file.path, Buffer.from(file.content, 'base64'), true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (sha(await readBounded(dir, file.path)) !== file.sha256)
        throw new Fault('bundle_integrity', 'Installed bundle has been changed.');
    }
  }
  return bundle;
}
