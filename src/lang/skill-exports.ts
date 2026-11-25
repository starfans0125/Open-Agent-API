import { parse as parseYaml } from 'yaml';
import type { AgentBundle, AgentDefinition } from '../core/contracts.js';
import {
  exportedSkillName,
  MAX_SKILL_EXPORT_FILE_BYTES,
  SKILL_ENTRY_FILE,
} from '../core/skill-files.js';
import { Fault } from '../core/util.js';

type SkillDeclaration = AgentDefinition['skills'][number];

export function skillExportPaths(skill: SkillDeclaration): Map<string, string> {
  const files = new Map<string, string>();
  if (skill.exportFiles === undefined) return files;
  const prefix = skill.path.slice(0, skill.path.lastIndexOf('/') + 1);
  files.set(SKILL_ENTRY_FILE, skill.path);
  for (const file of skill.exportFiles) files.set(file, `${prefix}${file}`);
  return files;
}

export function validateSkillExports(
  bundle: AgentBundle,
  checkMetadata: (value: unknown) => void,
): void {
  if (!bundle.agent.skills.some((skill) => skill.exportFiles !== undefined)) return;
  const names = new Set<string>();
  const files = new Map(bundle.files.map((file) => [file.path, file]));
  for (const skill of bundle.agent.skills) {
    if (skill.exportFiles === undefined) continue;
    const prefix = skill.path.split('/');
    const paths = skillExportPaths(skill);
    if (
      !exportedSkillName.safeParse(skill.name).success ||
      prefix.at(-2) !== skill.name ||
      prefix.at(-1) !== SKILL_ENTRY_FILE ||
      names.has(skill.name) ||
      paths.size !== skill.exportFiles.length + 1
    )
      throw new Fault(
        'invalid_skill',
        'Skill exports need a unique name, skill-name/SKILL.md and distinct extra files.',
      );
    names.add(skill.name);
    for (const [name, path] of paths) {
      const file = files.get(path);
      if (!file) throw new Fault('missing_skill', 'A declared skill export file is missing.');
      if (Buffer.byteLength(file.content, 'base64') > MAX_SKILL_EXPORT_FILE_BYTES)
        throw new Fault('invalid_skill', 'An exported skill file exceeds 512 KiB.');
      if (name !== SKILL_ENTRY_FILE) continue;
      const bytes = Buffer.from(file.content, 'base64');
      const text = bytes.toString('utf8');
      const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      let metadata: Record<string, unknown> | undefined;
      if (header && Buffer.from(text).equals(bytes)) {
        try {
          metadata = parseYaml(header[1]!, { maxAliasCount: 0 });
        } catch {
          // Reject invalid frontmatter without echoing the file in the error.
        }
      }
      if (
        metadata?.name !== skill.name ||
        typeof metadata.description !== 'string' ||
        !metadata.description.trim()
      )
        throw new Fault(
          'invalid_skill',
          'Exported SKILL.md needs UTF-8 YAML frontmatter with a matching name and a description.',
        );
      checkMetadata(metadata);
    }
  }
}
