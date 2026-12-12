/**
 * Z-12 multi-file deployment: a skill package is deployed as a whole tree, scripts are gated by
 * `allowScripts`, modes survive, stale files are pruned, and rollback covers every file.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentDeployError,
  applyAgentDeploy,
  previewAgentDeploy,
  rollbackAgentDeploy,
  type AgentDeployArtifact,
  type AgentDeployFile,
  type AgentDeployOptions,
} from '../src/skills/agent-deploy.js';

const cleanup: string[] = [];

function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-multifile-'));
  cleanup.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of cleanup.splice(0).reverse()) fs.rmSync(dir, { recursive: true, force: true });
});

function options(home: string, extra: Partial<AgentDeployOptions> = {}): AgentDeployOptions {
  return {
    homeDir: home,
    targets: [{ target: 'universal', root: path.join(home, 'skills'), format: 'skill-md' }],
    snapshotRoot: path.join(home, 'snapshots'),
    ...extra,
  };
}

const FILES: AgentDeployFile[] = [
  { path: 'SKILL.md', content: '# Fixture skill\n', mode: 0o664 },
  { path: 'scripts/run.py', content: '#!/usr/bin/env python3\nprint("run")\n', mode: 0o755 },
  { path: 'scripts/lib/helper.py', content: 'def helper():\n    return 42\n', mode: 0o644 },
  { path: 'references/guide.md', content: '# Guide\n', mode: 0o664 },
  { path: 'references/deep/notes.md', content: '# Notes\n', mode: 0o664 },
];

function artifact(files: AgentDeployFile[] = FILES): AgentDeployArtifact {
  return { id: 'fixture-skill', kind: 'skill', target: 'universal', files };
}

function tree(root: string): Record<string, { content: string; mode: string }> {
  const out: Record<string, { content: string; mode: string }> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute, relative);
      else out[relative] = { content: fs.readFileSync(absolute, 'utf8'), mode: (fs.statSync(absolute).mode & 0o777).toString(8) };
    }
  };
  if (fs.existsSync(root)) walk(root, '');
  return out;
}

function deploy(
  opts: AgentDeployOptions,
  files: AgentDeployFile[] = FILES,
): { snapshotId: string; skipped: Array<{ path: string; reason: string }> } {
  const artifacts = [artifact(files)];
  const preview = previewAgentDeploy(artifacts, opts);
  const applied = applyAgentDeploy(preview, artifacts, true, opts);
  return { snapshotId: applied.snapshotId, skipped: preview.skipped };
}

describe('agent deploy: multi-file skill package', () => {
  it('writes documents and references but skips scripts unless allowScripts is set', () => {
    const home = tempHome();
    const opts = options(home);

    const result = deploy(opts);

    const deployed = tree(path.join(home, 'skills', 'fixture-skill'));
    expect(Object.keys(deployed).sort()).toEqual(['SKILL.md', 'references/deep/notes.md', 'references/guide.md']);
    expect(deployed['SKILL.md']).toEqual({ content: '# Fixture skill\n', mode: '664' });
    expect(result.skipped.map((entry) => entry.path).sort()).toEqual([
      'scripts/lib/helper.py',
      'scripts/run.py',
    ]);
    expect(result.skipped.every((entry) => entry.reason === 'script')).toBe(true);
  });

  it('writes every attachment with its mode when allowScripts is set', () => {
    const home = tempHome();
    const opts = options(home, { allowScripts: true });

    const result = deploy(opts);

    const deployed = tree(path.join(home, 'skills', 'fixture-skill'));
    expect(Object.keys(deployed).sort()).toEqual(FILES.map((file) => file.path).sort());
    expect(deployed['scripts/run.py'].mode).toBe('755');
    expect(deployed['scripts/lib/helper.py'].mode).toBe('644');
    expect(deployed['references/guide.md'].mode).toBe('664');
    expect(result.skipped).toEqual([]);
  });

  it('is idempotent: a second deploy of the same package changes nothing', () => {
    const home = tempHome();
    const opts = options(home, { allowScripts: true });
    deploy(opts);
    const before = tree(path.join(home, 'skills'));

    deploy(opts);

    expect(tree(path.join(home, 'skills'))).toEqual(before);
  });

  it('prunes files the new version dropped and rollback brings them back', () => {
    const home = tempHome();
    const opts = options(home, { allowScripts: true, allowDelete: true });
    deploy(opts);
    const skillRoot = path.join(home, 'skills', 'fixture-skill');
    const v1 = tree(skillRoot);
    expect(fs.existsSync(path.join(skillRoot, 'references', 'deep', 'notes.md'))).toBe(true);

    const v2 = FILES.filter((file) => file.path !== 'references/deep/notes.md');
    const second = deploy(opts, v2);
    expect(fs.existsSync(path.join(skillRoot, 'references', 'deep', 'notes.md'))).toBe(false);

    rollbackAgentDeploy(second.snapshotId, opts);
    expect(tree(skillRoot)).toEqual(v1);
  });

  it('reports stale files instead of deleting them when allowDelete is off', () => {
    const home = tempHome();
    const opts = options(home, { allowScripts: true });
    deploy(opts);

    const v2 = FILES.filter((file) => file.path !== 'references/deep/notes.md');
    const result = deploy(opts, v2);

    expect(result.skipped.map((entry) => entry.reason)).toContain('stale');
    expect(fs.existsSync(path.join(home, 'skills', 'fixture-skill', 'references', 'deep', 'notes.md'))).toBe(true);
  });

  it('rolls back content and mode of every touched file', () => {
    const home = tempHome();
    const opts = options(home, { allowScripts: true });
    fs.mkdirSync(path.join(home, 'skills', 'fixture-skill'), { recursive: true });
    fs.writeFileSync(path.join(home, 'skills', 'fixture-skill', 'SKILL.md'), '# old\n');
    fs.chmodSync(path.join(home, 'skills', 'fixture-skill', 'SKILL.md'), 0o600);

    const first = deploy(opts);
    rollbackAgentDeploy(first.snapshotId, opts);

    const restored = path.join(home, 'skills', 'fixture-skill', 'SKILL.md');
    expect(fs.readFileSync(restored, 'utf8')).toBe('# old\n');
    expect(fs.statSync(restored).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(home, 'skills', 'fixture-skill', 'references'))).toBe(false);
  });

  it('rejects a package path that escapes the skill directory', () => {
    const home = tempHome();
    const opts = options(home);
    const artifacts = [artifact([{ path: '../escape.md', content: 'x' }])];

    expect(() => previewAgentDeploy(artifacts, opts)).toThrow(AgentDeployError);
  });

  it('rejects apply when options changed after the preview', () => {
    const home = tempHome();
    const artifacts = [artifact()];
    const preview = previewAgentDeploy(artifacts, options(home));

    expect(() => applyAgentDeploy(preview, artifacts, true, options(home, { allowScripts: true }))).toThrow(
      /changed after preview/,
    );
  });

  it('rejects a symlink on the deploy path', () => {
    const home = tempHome();
    const opts = options(home);
    const outside = path.join(home, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(home, 'skills'), { recursive: true });
    fs.symlinkSync(outside, path.join(home, 'skills', 'fixture-skill'), 'dir');

    expect(() => previewAgentDeploy([artifact()], opts)).toThrow(/symlink/i);
  });

  it('deletes a whole package on request and restores every file on rollback', () => {
    const home = tempHome();
    const opts = options(home, { allowScripts: true, allowDelete: true });
    deploy(opts);
    const before = tree(path.join(home, 'skills', 'fixture-skill'));

    const artifacts: AgentDeployArtifact[] = [{ id: 'fixture-skill', kind: 'skill', target: 'universal', delete: true }];
    const preview = previewAgentDeploy(artifacts, opts);
    expect(preview.actions).toHaveLength(FILES.length);
    const applied = applyAgentDeploy(preview, artifacts, true, opts);

    expect(tree(path.join(home, 'skills', 'fixture-skill'))).toEqual({});

    rollbackAgentDeploy(applied.snapshotId, opts);
    expect(tree(path.join(home, 'skills', 'fixture-skill'))).toEqual(before);
  });

  it('keeps the single-file contract for artifacts without files', () => {
    const home = tempHome();
    const opts = options(home);
    const artifacts: AgentDeployArtifact[] = [{ id: 'solo', kind: 'skill', target: 'universal', content: '# solo\n' }];

    applyAgentDeploy(previewAgentDeploy(artifacts, opts), artifacts, true, opts);

    expect(tree(path.join(home, 'skills', 'solo'))).toEqual({ 'SKILL.md': { content: '# solo\n', mode: '644' } });
  });
});
