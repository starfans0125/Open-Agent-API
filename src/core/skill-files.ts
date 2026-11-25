import { z } from 'zod';

export const SKILL_ENTRY_FILE = 'SKILL.md';
export const MAX_SKILL_EXPORT_FILES = 32;
export const MAX_SKILL_EXPORT_FILE_BYTES = 512 * 1024;
export const exportedSkillName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export const exportedSkillPath = z
  .string()
  .min(1)
  .max(160)
  .refine(
    (value) =>
      !/[^a-zA-Z0-9._/-]/.test(value) &&
      value.split('/').every((segment) => segment && segment !== '.' && segment !== '..'),
    'Expected a portable relative skill file path.',
  );

export const skillDeclarationSchema = (name: z.ZodString) =>
  z
    .object({
      name,
      description: z.string().max(4000),
      path: z.string(),
      exportFiles: z
        .array(exportedSkillPath)
        .max(MAX_SKILL_EXPORT_FILES - 1)
        .optional(),
    })
    .strict();

export function skillExportPaths(skill: {
  path: string;
  exportFiles?: readonly string[] | undefined;
}): Map<string, string> {
  const files = new Map<string, string>();
  if (skill.exportFiles === undefined) return files;
  const prefix = skill.path.slice(0, skill.path.lastIndexOf('/') + 1);
  files.set(SKILL_ENTRY_FILE, skill.path);
  for (const file of skill.exportFiles) files.set(file, `${prefix}${file}`);
  return files;
}
