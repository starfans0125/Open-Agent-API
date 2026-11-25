import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { exportedSkillPath, MAX_SKILL_EXPORT_FILE_BYTES } from '../core/skill-files.js';
import type { Principal } from '../core/contracts.js';
import { Fault, noAgent, sha } from '../core/util.js';
import { skillExportPaths } from '../lang/skill-exports.js';
import { authorize } from '../kernel/submission.js';
import type { Store } from '../store/store.js';
import type { Auth } from './auth.js';
import { definitionQuery, skillExportQuery } from './discovery.js';

type SkillExportQuery = z.infer<typeof skillExportQuery>;

export type SkillExportManifest = {
  agent: string;
  agent_version: string;
  skill: string;
  files: { path: string; bytes: number; sha256: string }[];
};

const skillContentQuery = skillExportQuery
  .extend({
    agent_version: definitionQuery.shape.agent_version.unwrap(),
    file: exportedSkillPath,
  })
  .strict();

const missingExport = () =>
  new Fault('skill_export_not_found', 'The skill file is not exported by this publication.', 404);

export function registerSkillRoutes(app: FastifyInstance, auth: Auth, store: Store): void {
  function resolve(p: Principal, query: SkillExportQuery) {
    authorize(p, query.agent, 'read');
    auth.require(p, 'files');
    const owner = p.owner;
    // The current publication is the grant. Historical bundle rows cannot extend it.
    const [current] = store.agentIndex(owner, [query.agent]);
    if (!current || (query.agent_version !== undefined && current.digest !== query.agent_version))
      throw noAgent();
    const bundle = store.bundle(owner, query.agent, current.digest);
    const skill = bundle.agent.skills.find(
      (s) => s.name === query.skill && s.exportFiles !== undefined,
    );
    if (!skill) throw missingExport();
    return { bundle, paths: skillExportPaths(skill) };
  }

  app.get('/v1/catalog/skill', async (req, reply) => {
    const query = skillExportQuery.parse(req.query);
    const { bundle, paths } = resolve(req.principal, query);
    const index = new Map(bundle.files.map((file) => [file.path, file]));
    const result: SkillExportManifest = {
      agent: bundle.agent.id,
      agent_version: bundle.digest,
      skill: query.skill,
      files: [...paths].map(([path, bundlePath]) => {
        const file = index.get(bundlePath);
        if (!file) throw missingExport();
        return { path, bytes: Buffer.byteLength(file.content, 'base64'), sha256: file.sha256 };
      }),
    };
    return reply.header('Cache-Control', 'private, no-store').send(result);
  });

  app.get('/v1/catalog/skill/content', async (req, reply) => {
    const query = skillContentQuery.parse(req.query);
    const { bundle, paths } = resolve(req.principal, query);
    const path = paths.get(query.file);
    const file = path && bundle.files.find((file) => file.path === path);
    if (!file) throw missingExport();
    if (Buffer.byteLength(file.content, 'base64') > MAX_SKILL_EXPORT_FILE_BYTES)
      throw new Error('Stored skill export exceeds its size limit.');
    const bytes = Buffer.from(file.content, 'base64');
    if (sha(bytes) !== file.sha256)
      throw new Error('Stored skill export failed its integrity check.');
    return reply
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', 'attachment')
      .header('X-Content-Type-Options', 'nosniff')
      .type('application/octet-stream')
      .send(bytes);
  });
}
