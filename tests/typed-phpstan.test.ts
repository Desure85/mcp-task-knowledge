import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TypedEdgeStore } from '../src/code/typed/typed-store.js';
import { PhpstanResolver, normalizeClass } from '../src/code/typed/phpstan.js';

/**
 * The typed resolver, without docker: the command is whatever writes the rows, and the provider only
 * maps them to `seed`/`owner` and stores them with their provenance. The two behaviours that matter
 * for the ranking: a row becomes an edge with its source, and a site the analyser flagged as a lying
 * docblock is downgraded instead of trusted.
 */
let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-phpstan-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/Sender.php'), ['<?php', 'class Sender', '{', '    function push()', '    {', '        $w->deliver();', '        $w->retry();', '    }', '}'].join('\n'));
  fs.writeFileSync(path.join(dir, 'src/Other.php'), ['<?php', 'class Other', '{', '}'].join('\n'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function fixtures(root: string) {
  const rows = [
    [path.join(root, 'src/Sender.php'), 6, 'method', 'deliver', 'app\\Webhook', 'app\\Webhook', 'native'],
    [path.join(root, 'src/Sender.php'), 7, 'method', 'retry', 'app\\Webhook', 'app\\Webhook', 'phpdoc'],
    // Outside the repository: must not become an edge.
    ['/usr/lib/php/Exception.php', 3, 'method', 'getMessage', 'Exception', 'Exception', 'native'],
  ];
  const errors = {
    files: {
      [path.join(root, 'src/Sender.php')]: { messages: [{ message: 'PHPDoc tag @var for variable $w is incompatible with native type Sender.', line: 7 }] },
    },
  };
  return { rows, errors };
}

function resolver() {
  const { rows, errors } = fixtures(dir);
  const store = new TypedEdgeStore(path.join(dir, 'typed.sqlite'));
  const command = ['bash', '-lc', `printf '%s\\n' ${rows.map((row) => `'${JSON.stringify(row)}'`).join(' ')} > '${path.join(dir, 'rows.jsonl')}'; printf '%s' '${JSON.stringify(errors)}' > '${path.join(dir, 'errors.json')}'`];
  const instance = new PhpstanResolver({
    project: 'fixture',
    root: dir,
    config: { command, rowsPath: path.join(dir, 'rows.jsonl'), errorsPath: path.join(dir, 'errors.json'), files: 2 },
    store,
    resolveClass: (name) => (normalizeClass(name) === 'app\\webhook' ? 'hook' : undefined),
    ownerAt: (file, line) => (file === 'src/Sender.php' && line >= 3 && line <= 9 ? 'sender' : undefined),
  });
  return { instance, store };
}

describe('typed resolver: phpstan', () => {
  it('maps rows to seed/owner with their provenance and drops what is outside the repository', async () => {
    const { instance, store } = resolver();
    await instance.refresh();
    const status = instance.status();
    expect(status.state).toBe('ready');
    expect(status.bySource).toEqual({ native: 1, 'phpdoc-mismatch': 1 });
    expect(status.files).toBe(2);
    const edges = store.edgesFor(['hook']);
    expect(edges.map((edge) => [edge.owner, edge.source]).sort()).toEqual([['sender', 'native'], ['sender', 'phpdoc-mismatch']]);
  });

  it('downgrades the site the analyser reported as a lying docblock', async () => {
    const { instance, store } = resolver();
    await instance.refresh();
    const mismatch = store.edgesFor(['hook']).find((edge) => edge.source === 'phpdoc-mismatch');
    expect(mismatch?.owner).toBe('sender');
  });

  it('reads either separator as the same class name', () => {
    expect(normalizeClass('common\\models::Workspace')).toBe(normalizeClass('\\common\\models\\Workspace'));
  });

  it('is off when the group is disabled', async () => {
    const store = new TypedEdgeStore(path.join(dir, 'typed-off.sqlite'));
    const instance = new PhpstanResolver({
      project: 'fixture',
      root: dir,
      config: { enabled: false },
      store,
      resolveClass: () => undefined,
      ownerAt: () => undefined,
    });
    await instance.refresh();
    expect(instance.status().state).toBe('off');
  });
});
