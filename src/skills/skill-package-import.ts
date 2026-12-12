/**
 * Import a whole skill directory (SKILL.md + attachments) into the package store.
 *
 * The server reads a directory outside DATA_DIR here, so the source must live under one of the
 * configured import roots (`SKILL_IMPORT_ROOTS`, comma-separated; defaults are the agent skill
 * directories). The directory itself is validated by `readSkillPackage`: symlinks are rejected,
 * `..`/absolute paths inside the package are rejected, per-file/total/file-count limits apply.
 */

import fs from 'node:fs';
import path from 'node:path';
import { SkillPackageError, SkillPackageStore, normalizeSkillPackageName, type SkillPackage } from './skill-package.js';

export const DEFAULT_IMPORT_ROOTS = ['~/.agents/skills', '~/.claude/skills', '~/.config/opencode/skills'];

function expandHome(value: string): string {
  if (value === '~') return process.env.HOME ?? value;
  if (value.startsWith('~/')) return path.join(process.env.HOME ?? '', value.slice(2));
  return value;
}

export function skillImportRoots(configured = process.env.SKILL_IMPORT_ROOTS): string[] {
  const listed = (configured ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return (listed.length > 0 ? listed : DEFAULT_IMPORT_ROOTS).map((entry) => path.resolve(expandHome(entry)));
}

/** Real path of `sourceDir` when it sits under an allowed import root; throws otherwise. */
export function resolveImportSource(sourceDir: string, roots: string[] = skillImportRoots()): string {
  const resolved = path.resolve(expandHome(sourceDir));
  if (!fs.existsSync(resolved)) {
    throw new SkillPackageError('PACKAGE_NOT_FOUND', `import source not found: ${sourceDir}`);
  }
  const real = fs.realpathSync.native(resolved);
  if (!fs.statSync(real).isDirectory()) {
    throw new SkillPackageError('PACKAGE_NOT_FOUND', `import source is not a directory: ${sourceDir}`);
  }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const realRoot = fs.realpathSync.native(root);
    if (real === realRoot || real.startsWith(realRoot + path.sep)) return real;
  }
  throw new SkillPackageError(
    'PATH_ESCAPE',
    `import source is outside the allowed roots (${roots.join(', ')}): ${sourceDir}`,
  );
}

export interface SkillImportOptions {
  name?: string;
  overwrite?: boolean;
  roots?: string[];
}

export function importSkillPackageFromDir(
  store: SkillPackageStore,
  sourceDir: string,
  options: SkillImportOptions = {},
): SkillPackage {
  const source = resolveImportSource(sourceDir, options.roots ?? skillImportRoots());
  const name = normalizeSkillPackageName(options.name ?? path.basename(source));
  return store.install(source, name, { overwrite: options.overwrite });
}
