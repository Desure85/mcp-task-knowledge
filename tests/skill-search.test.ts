/**
 * Search over skill packages: text attachments are indexed in full, scripts by path and first
 * lines, binaries never; every hit names the skill and the file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DATA_DIR } from '../src/config.js';
import { SkillPackageStore, writeSkillPackage } from '../src/skills/skill-package.js';
import { searchSkillPackages, skillSearchDocs } from '../src/skills/skill-search.js';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(DATA_DIR, `.tmp-skillsearch-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function storeWithFixture(): SkillPackageStore {
  const root = path.join(tempDir('store'), 'skill-packages');
  fs.mkdirSync(root, { recursive: true });
  writeSkillPackage(path.join(root, 'fixture-skill'), [
    { path: 'SKILL.md', content: '---\nname: fixture-skill\ndescription: Fixture\n---\n\n# Fixture skill\n' },
    { path: 'references/guide.md', content: '# Guide\n\nRun the triage checklist first.\n' },
    {
      path: 'scripts/run.py',
      content: `#!/usr/bin/env python3\n# unicorn runner\n${'pass\n'.repeat(10)}`,
      mode: 0o755,
    },
    {
      path: 'scripts/late.py',
      content: `#!/usr/bin/env python3\n${'pass\n'.repeat(80)}# latetoken here\n`,
      mode: 0o755,
    },
    { path: 'assets/logo.bin', content: Buffer.from('\u0000BINARYTOKEN\u0000', 'utf8') },
  ]);
  return new SkillPackageStore(root);
}

describe('skill package search', () => {
  it('indexes text attachments in full and names the file in every hit', () => {
    const store = storeWithFixture();

    const hits = searchSkillPackages(store, 'triage checklist');

    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]).toMatchObject({ skill: 'fixture-skill', file: 'references/guide.md', kind: 'reference' });
  });

  it('indexes scripts by path and first lines only', () => {
    const store = storeWithFixture();

    expect(searchSkillPackages(store, 'run.py').map((hit) => hit.file)).toContain('scripts/run.py');
    expect(searchSkillPackages(store, 'unicorn').map((hit) => hit.file)).toContain('scripts/run.py');
    expect(searchSkillPackages(store, 'latetoken')).toEqual([]);
  });

  it('never indexes binary attachments', () => {
    const store = storeWithFixture();

    expect(searchSkillPackages(store, 'BINARYTOKEN')).toEqual([]);
    expect(skillSearchDocs(store).map((doc) => doc.item.file)).not.toContain('assets/logo.bin');
  });

  it('filters by skill name', () => {
    const store = storeWithFixture();

    expect(searchSkillPackages(store, 'triage', { skill: 'other-skill' })).toEqual([]);
    expect(searchSkillPackages(store, 'triage', { skill: 'fixture-skill' }).length).toBeGreaterThan(0);
  });
});
