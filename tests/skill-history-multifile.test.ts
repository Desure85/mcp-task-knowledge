/**
 * History/diff/restore over a multi-file skill package: every attachment is tracked, a diff names
 * the changed file, and a restore brings back all package files of the chosen commit.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { GitHistory } from '../src/history/git.js';

const cleanup: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-multifile-'));
  cleanup.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of cleanup.splice(0).reverse()) fs.rmSync(dir, { recursive: true, force: true });
});

function write(root: string, relative: string, content: string): string {
  const target = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return relative;
}

const FILES = ['skill-packages/demo/SKILL.md', 'skill-packages/demo/references/guide.md', 'skill-packages/demo/scripts/run.sh'];

function seed(root: string): void {
  write(root, FILES[0], '# Demo v1\n');
  write(root, FILES[1], '# Guide v1\n');
  write(root, FILES[2], '#!/usr/bin/env bash\necho v1\n');
}

async function commitAll(history: GitHistory): Promise<string> {
  await history.enqueue(FILES);
  await history.flush();
  const log = await history.logPaths(['skill-packages/demo/**'], 10);
  return log[0].hash;
}

describe('history/diff/restore for a multi-file skill package', () => {
  it('tracks every package file and diffs the changed attachment by name', async () => {
    const root = tempDir();
    seed(root);
    const history = new GitHistory({ root, author: 'test <test@localhost>' });
    await history.init();
    await commitAll(history);

    const tracked = await history.tracked([':(glob)skill-packages/demo/**']);
    expect(tracked.sort()).toEqual([...FILES].sort());

    write(root, FILES[1], '# Guide v2\n');
    const second = await commitAll(history);

    const diff = await history.diffCommit(second, FILES);
    expect(diff).toContain('references/guide.md');
    expect(diff).toContain('-# Guide v1');
    expect(diff).toContain('+# Guide v2');
  });

  it('restores every file of a package from one commit', async () => {
    const root = tempDir();
    seed(root);
    const history = new GitHistory({ root, author: 'test <test@localhost>' });
    await history.init();
    const first = await commitAll(history);

    write(root, FILES[0], '# Demo v2\n');
    write(root, FILES[1], '# Guide v2\n');
    write(root, FILES[2], '#!/usr/bin/env bash\necho v2\n');
    await commitAll(history);

    for (const file of FILES) await history.restoreFile(first, file);

    expect(fs.readFileSync(path.join(root, ...FILES[0].split('/')), 'utf8')).toBe('# Demo v1\n');
    expect(fs.readFileSync(path.join(root, ...FILES[1].split('/')), 'utf8')).toBe('# Guide v1\n');
    expect(fs.readFileSync(path.join(root, ...FILES[2].split('/')), 'utf8')).toBe('#!/usr/bin/env bash\necho v1\n');
  });
});
