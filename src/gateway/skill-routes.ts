import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { exportedSkillPath } from '../core/skill-files.js';
import type { Principal } from '../core/contracts.js';
import { authorize } from '../kernel/submission.js';
import type { Store } from '../store/store.js';
import { readSkillFile, readSkillManifest } from '../store/skill-exports.js';
import type { Auth } from './auth.js';
import { definitionQuery, skillExportQuery } from './discovery.js';

type SkillExportQuery = z.infer<typeof skillExportQuery>;

export type SkillExportManifest = ReturnType<typeof readSkillManifest>;

const skillContentQuery = skillExportQuery
  .extend({
    agent_version: definitionQuery.shape.agent_version.unwrap(),
    file: exportedSkillPath,
  })
  .strict();

export function registerSkillRoutes(app: FastifyInstance, auth: Auth, store: Store): void {
  function requireRead(p: Principal, query: SkillExportQuery) {
    authorize(p, query.agent, 'read');
    auth.require(p, 'files');
  }

  app.get('/v1/catalog/skill', async (req, reply) => {
    const query = skillExportQuery.parse(req.query);
    requireRead(req.principal, query);
    const result = readSkillManifest(store, { ...query, owner: req.principal.owner });
    return reply.header('Cache-Control', 'private, no-store').send(result);
  });

  app.get('/v1/catalog/skill/content', async (req, reply) => {
    const query = skillContentQuery.parse(req.query);
    requireRead(req.principal, query);
    const bytes = readSkillFile(store, { ...query, owner: req.principal.owner });
    return reply
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', 'attachment')
      .header('X-Content-Type-Options', 'nosniff')
      .type('application/octet-stream')
      .send(bytes);
  });
}
