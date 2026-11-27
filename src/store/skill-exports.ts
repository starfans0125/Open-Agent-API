import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { bundleSchema, type AgentBundle } from '../core/contracts.js';
import { MAX_SKILL_EXPORT_FILE_BYTES, skillExportPaths } from '../core/skill-files.js';
import { Fault, noAgent, sha } from '../core/util.js';
import { matchesBundleDigest } from '../core/bundle-digest.js';

type Statements = { prepare(sql: string): StatementSync };

/** Rebuild only changed aliases, including publications made by older gateways after rollback. */
export function installSkillExports(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_skill_index(
      owner TEXT NOT NULL, agent_id TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(owner,agent_id),
      FOREIGN KEY(owner,agent_id) REFERENCES agents(owner,id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS agent_skill_bytes(
      owner TEXT NOT NULL, agent_id TEXT NOT NULL, digest TEXT NOT NULL, sha256 TEXT NOT NULL,
      content BLOB NOT NULL CHECK(length(content)<=${MAX_SKILL_EXPORT_FILE_BYTES}),
      PRIMARY KEY(owner,agent_id,digest,sha256),
      FOREIGN KEY(owner,agent_id) REFERENCES agents(owner,id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS agent_skill_files(
      owner TEXT NOT NULL, agent_id TEXT NOT NULL, digest TEXT NOT NULL, skill TEXT NOT NULL, path TEXT NOT NULL,
      ordinal INTEGER NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
      PRIMARY KEY(owner,agent_id,skill,path),
      FOREIGN KEY(owner,agent_id,digest,sha256) REFERENCES agent_skill_bytes(owner,agent_id,digest,sha256) ON DELETE CASCADE
    );`);
  const changed = db
    .prepare(
      `
    SELECT a.owner,a.id,a.digest FROM agents a
    LEFT JOIN agent_skill_index i ON i.owner=a.owner AND i.agent_id=a.id AND i.digest=a.digest
    WHERE i.digest IS NULL`,
    )
    .all();
  if (!changed.length) return;
  const payload = db.prepare(`
    SELECT payload FROM bundles WHERE owner=? AND agent_id=? AND digest=?
    AND CASE WHEN json_valid(payload) THEN EXISTS(
      SELECT 1 FROM json_each(payload,'$.agent.skills') s
      WHERE CASE WHEN s.type='object' THEN json_type(s.value,'$.exportFiles')='array' ELSE 0 END
    ) ELSE 0 END`);
  for (const row of changed) {
    const owner = String(row.owner),
      id = String(row.id),
      digest = String(row.digest);
    const source = payload.get(owner, id, digest);
    const bundle = source && bundleSchema.parse(JSON.parse(String(source.payload)));
    if (bundle) {
      const { digest: storedDigest, ...data } = bundle;
      if (storedDigest !== digest || data.agent.id !== id || !matchesBundleDigest(data, digest))
        throw new Fault(
          'bundle_integrity',
          'Skill export backfill did not match the published bundle.',
        );
    }
    writeProjection(db, owner, id, digest, bundle);
  }
}

/** The alias and its read projection must commit or roll back together. */
export function replaceSkillExports(store: Statements, owner: string, bundle: AgentBundle): void {
  writeProjection(store, owner, bundle.agent.id, bundle.digest, bundle);
}

function writeProjection(
  store: Statements,
  owner: string,
  agentId: string,
  digest: string,
  bundle?: AgentBundle,
): void {
  store.prepare('DELETE FROM agent_skill_files WHERE owner=? AND agent_id=?').run(owner, agentId);
  store.prepare('DELETE FROM agent_skill_bytes WHERE owner=? AND agent_id=?').run(owner, agentId);
  store
    .prepare(
      `
    INSERT INTO agent_skill_index VALUES(?,?,?) ON CONFLICT(owner,agent_id) DO UPDATE SET digest=excluded.digest`,
    )
    .run(owner, agentId, digest);
  if (!bundle?.agent.skills.some((skill) => skill.exportFiles !== undefined)) return;
  const insertBytes = store.prepare('INSERT INTO agent_skill_bytes VALUES(?,?,?,?,?)');
  const insertFile = store.prepare('INSERT INTO agent_skill_files VALUES(?,?,?,?,?,?,?,?)');
  const files = new Map(bundle.files.map((file) => [file.path, file]));
  const saved = new Set<string>();
  for (const skill of bundle.agent.skills) {
    let ordinal = 0;
    for (const [path, bundlePath] of skillExportPaths(skill)) {
      const file = files.get(bundlePath);
      if (!file) throw new Fault('missing_skill', 'A declared skill export file is missing.');
      if (!saved.has(file.sha256)) {
        insertBytes.run(owner, agentId, digest, file.sha256, Buffer.from(file.content, 'base64'));
        saved.add(file.sha256);
      }
      insertFile.run(
        owner,
        agentId,
        digest,
        skill.name,
        path,
        ordinal++,
        Buffer.byteLength(file.content, 'base64'),
        file.sha256,
      );
    }
  }
}

type SkillRead = { owner: string; agent: string; skill: string; agent_version?: string };
const filesForAlias = `
  FROM agents a LEFT JOIN agent_skill_files s
    ON s.owner=a.owner AND s.agent_id=a.id AND s.digest=a.digest AND s.skill=?`;
const activeAlias = 'WHERE a.owner=? AND a.id=? AND a.digest=coalesce(?,a.digest)';
const missingExport = () =>
  new Fault('skill_export_not_found', 'The skill file is not exported by this publication.', 404);

export function readSkillManifest(store: Statements, query: SkillRead) {
  const rows = store
    .prepare(
      `
    SELECT a.digest,s.path,s.bytes,s.sha256
    ${filesForAlias} ${activeAlias} ORDER BY s.ordinal`,
    )
    .all(query.skill, query.owner, query.agent, query.agent_version ?? null);
  if (!rows.length) throw noAgent();
  if (rows[0]!.path === null) throw missingExport();
  return {
    agent: query.agent,
    agent_version: String(rows[0]!.digest),
    skill: query.skill,
    files: rows.map((row) => ({
      path: String(row.path),
      bytes: Number(row.bytes),
      sha256: String(row.sha256),
    })),
  };
}

export function readSkillFile(
  store: Statements,
  query: SkillRead & { agent_version: string; file: string },
): Buffer {
  const row = store
    .prepare(
      `
    SELECT s.path,s.bytes,s.sha256,b.content
    ${filesForAlias} AND s.path=?
    LEFT JOIN agent_skill_bytes b
      ON b.owner=s.owner AND b.agent_id=s.agent_id AND b.digest=s.digest AND b.sha256=s.sha256
    ${activeAlias}`,
    )
    .get(query.skill, query.file, query.owner, query.agent, query.agent_version);
  if (!row) throw noAgent();
  if (row.path === null) throw missingExport();
  const content = row.content;
  if (
    !(content instanceof Uint8Array) ||
    content.byteLength > MAX_SKILL_EXPORT_FILE_BYTES ||
    content.byteLength !== row.bytes
  )
    throw new Error('Stored skill export failed its integrity check.');
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  if (sha(bytes) !== row.sha256) throw new Error('Stored skill export failed its integrity check.');
  return bytes;
}
