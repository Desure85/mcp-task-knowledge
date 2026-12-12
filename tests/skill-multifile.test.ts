/**
 * Multi-file skill packages: import a whole directory, keep every attachment and its mode,
 * export it back unchanged, and prove the path guards still hold.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { DATA_DIR } from '../src/config.js';
import {
  SKILL_FILE_NAME,
  SkillPackageError,
  SkillPackageStore,
  readSkillPackage,
} from '../src/skills/skill-package.js';
import { importSkillPackageFromDir, resolveImportSource } from '../src/skills/skill-package-import.js';
import { exportSkillPackage } from '../src/skills/skill-converters.js';
import { historyGlobs } from '../src/register/history.js';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(DATA_DIR, `.tmp-multifile-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function write(root: string, relative: string, content: string | Buffer, mode: number): string {
  const target = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  fs.chmodSync(target, mode);
  return target;
}

const SKILL_MD = [
  '---',
  'name: fixture-skill',
  'description: Fixture shaped like a real owner skill',
  '---',
  '',
  '# Fixture skill',
  '',
  'Read references/guide.md before doing anything.',
].join('\n');

/** Fixture mirroring a real owner skill: scripts, references, a nested folder and a binary. */
function fixtureSkill(parent: string): string {
  const root = path.join(parent, 'fixture-skill');
  write(root, SKILL_FILE_NAME, SKILL_MD, 0o664);
  write(root, 'scripts/run.py', '#!/usr/bin/env python3\nprint("run")\n', 0o755);
  write(root, 'scripts/lib/helper.py', 'def helper():\n    return 42\n', 0o644);
  write(root, 'scripts/check.sh', '#!/usr/bin/env bash\necho ok\n', 0o775);
  write(root, 'references/guide.md', '# Guide\n\nUse the triage checklist.\n', 0o664);
  write(root, 'references/deep/notes.md', '# Notes\n\nNested reference body.\n', 0o664);
  write(root, 'WORKFLOW.md', '# Workflow\n\nStep one.\n', 0o664);
  write(root, 'assets/logo.bin', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]), 0o644);
  return root;
}

function sha(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function tree(root: string): Map<string, { sha: string; mode: number }> {
  const out = new Map<string, { sha: string; mode: number }>();
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute, relative);
      else out.set(relative, { sha: sha(absolute), mode: fs.statSync(absolute).mode & 0o777 });
    }
  };
  walk(root, '');
  return out;
}

describe('multi-file skill import', () => {
  it('imports every attachment of a real-shaped skill with bytes and modes intact', () => {
    const parent = tempDir('import');
    const source = fixtureSkill(parent);
    const store = new SkillPackageStore(path.join(tempDir('store'), 'skill-packages'));

    const imported = importSkillPackageFromDir(store, source, { roots: [parent] });

    const original = readSkillPackage(source);
    expect(imported.files.map((file) => file.path)).toEqual(original.files.map((file) => file.path));
    expect(imported.totalBytes).toBe(original.totalBytes);
    for (const file of original.files) {
      const copy = imported.files.find((entry) => entry.path === file.path)!;
      expect(copy.sha256, file.path).toBe(file.sha256);
      expect(copy.mode, file.path).toBe(file.mode);
    }
    expect(tree(imported.root)).toEqual(tree(source));
  });

  it('refuses sources outside the allowed roots', () => {
    const parent = tempDir('roots');
    const source = fixtureSkill(parent);
    const store = new SkillPackageStore(path.join(tempDir('store2'), 'skill-packages'));
    const elsewhere = tempDir('elsewhere');

    expect(() => importSkillPackageFromDir(store, source, { roots: [elsewhere] })).toThrow(/outside the allowed roots/);
    expect(() => resolveImportSource('/etc', [elsewhere])).toThrow(SkillPackageError);
  });

  it('rejects a symlink inside the source package instead of following it', () => {
    const parent = tempDir('symlink');
    const source = fixtureSkill(parent);
    const outside = path.join(tempDir('outside'), 'secret.md');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(source, 'references', 'link.md'));

    const store = new SkillPackageStore(path.join(tempDir('store3'), 'skill-packages'));
    expect(() => importSkillPackageFromDir(store, source, { roots: [parent] })).toThrow(/symlink/i);
  });

  it('rejects an attachment above the per-file limit', () => {
    const parent = tempDir('big');
    const source = fixtureSkill(parent);
    fs.writeFileSync(path.join(source, 'references', 'huge.md'), Buffer.alloc(1024 * 1024 + 1, 0x61));

    const store = new SkillPackageStore(path.join(tempDir('store4'), 'skill-packages'));
    expect(() => importSkillPackageFromDir(store, source, { roots: [parent] })).toThrow(/limit/);
  });

  it('rejects an invalid package name', () => {
    const parent = tempDir('name');
    const source = fixtureSkill(parent);
    const store = new SkillPackageStore(path.join(tempDir('store5'), 'skill-packages'));
    expect(() => importSkillPackageFromDir(store, source, { roots: [parent], name: '../escape' })).toThrow(/invalid skill package name/);
  });
});

describe('multi-file skill export', () => {
  it('writes the whole package back, byte-for-byte and with modes', () => {
    const parent = tempDir('export');
    const source = fixtureSkill(parent);
    const store = new SkillPackageStore(path.join(tempDir('store6'), 'skill-packages'));
    const imported = importSkillPackageFromDir(store, source, { roots: [parent] });

    const target = tempDir('export-out');
    const result = exportSkillPackage(imported, target);

    expect(result.files.sort()).toEqual([...tree(source).keys()].sort());
    expect(tree(target)).toEqual(tree(source));
  });
});

describe('skill history covers the whole package', () => {
  it('tracks every file of a package, not only SKILL.md', () => {
    const globs = historyGlobs('skills', 'mcp', 'fixture-skill');
    expect(globs).toContain('skill-packages/fixture-skill/**');
  });
});
