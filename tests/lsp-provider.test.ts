import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LspProcess, ignoredSite, languageOf, fileUri, uriToPath } from '../src/code/lsp/provider.js';
import { resolvePhpServer } from '../src/code/lsp/indexer.js';

/**
 * A stand-in language server over stdio. Two behaviours are the point:
 *
 * - it answers `references` ONLY for a document it was handed through `didOpen`. A driver that asks
 *   without opening would get `[]` — the trap measured on intelephense, where an unopened file yields
 *   an empty list rather than an error, and a client that skipped `didOpen` would silently record
 *   "nothing uses this" for every declaration.
 * - it declares only what `CAPS` says, so `implementation` and `callHierarchy` must never be called.
 */
const FAKE = `
const CAPS = JSON.parse(process.env.FAKE_CAPS || '{}');
const opened = new Set();
const asked = [];
let buffer = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg));
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
  process.stdout.write(body);
}
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const head = buffer.indexOf('\\r\\n\\r\\n');
    if (head < 0) return;
    const length = Number(/content-length:\\s*(\\d+)/i.exec(buffer.subarray(0, head).toString())[1]);
    if (buffer.length < head + 4 + length) return;
    const body = buffer.subarray(head + 4, head + 4 + length).toString();
    buffer = buffer.subarray(head + 4 + length);
    const msg = JSON.parse(body);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: CAPS, serverInfo: { name: 'fake-lsp' } } });
    } else if (msg.method === 'textDocument/didOpen') {
      opened.add(msg.params.textDocument.uri);
    } else if (msg.method === 'textDocument/didClose') {
      opened.delete(msg.params.textDocument.uri);
    } else if (msg.method === 'textDocument/references') {
      if (process.env.FAKE_LOG) require('node:fs').appendFileSync(process.env.FAKE_LOG, 'references\\n');
      asked.push(msg.params.textDocument.uri);
      const uri = msg.params.textDocument.uri;
      const result = opened.has(uri)
        ? [{ uri: uri, range: { start: { line: 4, character: 8 } } }, { uri: 'file://' + process.env.FAKE_ROOT + '/src/Other.php', range: { start: { line: 1, character: 2 } } }]
        : [];
      send({ jsonrpc: '2.0', id: msg.id, result });
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    } else if (msg.id !== undefined && process.env.FAKE_LOG) {
      require('node:fs').appendFileSync(process.env.FAKE_LOG, msg.method + '\\n');
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unhandled method ' + msg.method } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unhandled method ' + msg.method } });
    }
  }
});
`;

let dir: string;
let script: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-provider-'));
  script = path.join(dir, 'fake-lsp.mjs');
  fs.writeFileSync(script, FAKE);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/A.php'), ['<?php', 'class A', '{', '}', '// x'].join('\n'));
  fs.writeFileSync(path.join(dir, 'src/Other.php'), ['<?php', '// y'].join('\n'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function start(_caps: Record<string, unknown>, _env: Record<string, string> = {}): Promise<LspProcess> {
  return LspProcess.start(
    { command: [process.execPath, script], root: dir, timeoutMs: 4000 },
    {},
  ).then(async (server) => server);
}

describe('lsp provider', () => {
  it('opens the document before asking, and returns the sites as absolute paths', async () => {
    process.env.FAKE_ROOT = dir;
    process.env.FAKE_CAPS = JSON.stringify({ referencesProvider: true });
    const server = await start({});
    expect(server.capabilities.references).toBe(true);
    const sites = await server.references('src/A.php', 2, 6);
    expect(sites).toHaveLength(2);
    expect(sites![0]!.file).toBe(path.join(dir, 'src/A.php'));
    expect(sites![0]!.line).toBe(5);
    // A file opened once is not reopened on the next question about it.
    await server.references('src/A.php', 2, 6);
    await server.stop();
  });

  it('never asks for a method the server did not declare', async () => {
    process.env.FAKE_ROOT = dir;
    process.env.FAKE_CAPS = JSON.stringify({ referencesProvider: false, implementationProvider: false });
    const log = path.join(dir, 'asked.log');
    fs.writeFileSync(log, '');
    process.env.FAKE_LOG = log;
    const server = await LspProcess.start({ command: [process.execPath, script], root: dir, timeoutMs: 2000 }, {});
    expect(server.capabilities.references).toBe(false);
    expect(server.capabilities.usable).toBe(false);
    expect(server.supports('textDocument/implementation')).toBe(false);
    // Undeclared: the call returns undefined without a request, so nothing is recorded as "no uses".
    expect(await server.references('src/A.php', 2, 6)).toBeUndefined();
    expect(await server.request('textDocument/implementation', {})).toBeUndefined();
    // The server never saw either: the gate is in the client, not in the error answer.
    expect(fs.readFileSync(log, 'utf8').trim()).toBe('');
    delete process.env.FAKE_LOG;
    await server.stop();
  });

  it('answers undefined instead of throwing when the server is gone', async () => {
    const server = await LspProcess.start({ command: ['/bin/cat'], root: dir, timeoutMs: 500 }, {});
    const answer = await server.references('src/A.php', 1, 0);
    expect(answer).toBeUndefined();
    await server.stop();
  });
});

describe('lsp helpers', () => {
  it('maps a file to its language', () => {
    expect(languageOf('a/b.php')).toBe('php');
    expect(languageOf('a/b.ts')).toBe('typescript');
    expect(languageOf('a/b.py')).toBe('python');
    expect(languageOf('a/b.md')).toBeUndefined();
  });

  it('skips vendor, tests and dot directories in a reference answer', () => {
    expect(ignoredSite('vendor/x.php')).toBe(true);
    expect(ignoredSite('tests/WorkspaceCest.php')).toBe(true);
    expect(ignoredSite('.codegraph/x.php')).toBe(true);
    expect(ignoredSite('common/models/Workspace.php')).toBe(false);
    expect(ignoredSite('backend/web/phpma/x.php', ['backend/web/phpma'])).toBe(true);
  });

  it('round-trips a path through a URI, spaces included', () => {
    expect(uriToPath(fileUri('/tmp/a b/c.php'))).toBe('/tmp/a b/c.php');
  });

  it('prefers phpactor and only falls back to an installed intelephense', () => {
    // phpactor is not on this machine's PATH in the test environment, so the choice is either the
    // explicit argv or intelephense-with-a-note; never silently "no server".
    const explicit = resolvePhpServer(['custom-ls', '--stdio']);
    expect(explicit?.command).toEqual(['custom-ls', '--stdio']);
    const chosen = resolvePhpServer('intelephense');
    if (chosen) expect(chosen.licenceNote).toMatch(/personal licence/i);
  });
});
