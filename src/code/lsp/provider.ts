/**
 * A language server over stdio, used as one more source of edges for "who uses X".
 *
 * The server is a warm process per project: start once, ask `textDocument/references` for a
 * declaration position, keep the answers in our own store (lsp/edge-store.ts). Only the methods the
 * server declares in `initialize` are ever called — a paid IDE edition answers an undeclared method
 * with `-32601` or an object that is not a location list, and a driver that guesses would silently
 * record nothing (measured on intelephense: `references` yes, `implementation` declared false,
 * `prepareCallHierarchy` unhandled).
 *
 * One non-obvious rule from the reference driver (`kb-exp/lsp/lsp_gold.py`): a language server may
 * answer `references` with an empty list for a file it has not been handed, so the document is
 * opened with its text before the request and closed after it.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LspLocation {
  file: string;
  /** 1-based line of the reference site. */
  line: number;
  character: number;
}

export interface LspCapabilities {
  references: boolean;
  implementation: boolean;
  definition: boolean;
  /** The server cannot be asked "who uses" at all: the source is off for this project. */
  usable: boolean;
  declared: Record<string, boolean>;
}

export interface LspServerSpec {
  /** argv of the server; `["docker","run","-i",…]` is a server too. */
  command: string[];
  /** Root the server indexes (`rootUri`). */
  root: string;
  /** Where the server keeps its own index, so a restart does not re-index. */
  storage?: string;
  /** Per-request timeout (default 5000 ms): past it the answer goes without LSP, it is not an error. */
  timeoutMs?: number;
  /** Server memory cap, applied as NODE_OPTIONS for a Node-based server. */
  memoryMb?: number;
  /** What the licence allows, told to the user in `code_status`. */
  licenceNote?: string;
  /** Excluded from the reference answer (relative path fragments); defaults match codegraph's skips. */
  exclude?: string[];
  /**
   * Ask the server to rebuild its own index. A server killed mid-pass can leave a lock behind and
   * then never answer `initialize`; the retry clears it instead of waiting forever.
   */
  clearCache?: boolean;
  /** How long to wait for `initialize` (default 60 s). */
  initTimeoutMs?: number;
}

/** Default server per language; PHP prefers the MIT server, because intelephense cannot be shipped. */
export const DEFAULT_LSP_COMMANDS: Record<string, string[]> = {
  php: ['phpactor', 'language-server'],
  typescript: ['typescript-language-server', '--stdio'],
  javascript: ['typescript-language-server', '--stdio'],
  python: ['pyright-langserver', '--stdio'],
};

export function languageOf(file: string): string | undefined {
  if (/\.php$/i.test(file)) return 'php';
  if (/\.[cm]?tsx?$/i.test(file)) return 'typescript';
  if (/\.[cm]?jsx?$/i.test(file)) return 'javascript';
  if (/\.py$/i.test(file)) return 'python';
  return undefined;
}

const IGNORED = [/(^|\/)\./, /(^|\/)vendor\//, /(^|\/)node_modules\//, /(^|\/)tests?\//, /(^|\/)migrations\//, /\.(min|gen)\./];

export function ignoredSite(relative: string, exclude: string[] = []): boolean {
  if (IGNORED.some((re) => re.test(relative))) return true;
  return exclude.some((fragment) => relative.includes(fragment));
}

/**
 * A reference that is not a use: an import, a namespace line, a docblock, an attribute. A language
 * server counts all of them — `use Common\Models\Workspace;` makes every file that mentions the class
 * its "user" — while codegraph's callers count calls only. Keeping them would inflate the graph with
 * dependencies and drown the real call sites.
 */
export function isDependencyLine(text: string): boolean {
  const line = text.trim();
  if (!line) return false;
  return /^(use|namespace)\s/.test(line) || /^\*/.test(line) || /^\/\*/.test(line) || /^#\[/.test(line) || /^(abstract\s+|final\s+)?(class|interface|trait)\s/.test(line) || /^extends\s/.test(line);
}

/** `file://` URI of an absolute path, encoded the way a language server expects. */
export function fileUri(absolute: string): string {
  return `file://${absolute.split('/').map((part) => encodeURIComponent(part)).join('/')}`;
}

export function uriToPath(uri: string): string {
  return decodeURIComponent(uri.replace(/^file:\/\//, ''));
}

interface Pending {
  resolve: (value: unknown) => void;
  timer: NodeJS.Timeout;
}

/**
 * One running server. `request` resolves `undefined` on timeout or an error answer: the caller adds
 * what it has and says the source was unavailable, it never fails the whole search on one bad file.
 */
/** IDE features a server may withhold (intelephense: implementation and call hierarchy are paid). */
const METHOD_CAPABILITY: Record<string, string> = {
  'textDocument/references': 'referencesProvider',
  'textDocument/implementation': 'implementationProvider',
  'textDocument/definition': 'definitionProvider',
  'textDocument/typeDefinition': 'typeDefinitionProvider',
  'textDocument/prepareCallHierarchy': 'callHierarchyProvider',
};

export class LspProcess {
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<number, Pending>();
  private seq = 0;
  private opened = new Set<string>();
  private closed = false;
  private exitReason?: string;
  private readonly timeouts: number[] = [];
  indexingDone = false;
  indexedMs?: number;
  private readonly startedAt = Date.now();
  /** Filled by `start()` from the server's own `initialize` answer. */
  capabilities!: LspCapabilities;
  serverName: string;

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    readonly spec: LspServerSpec,
    private readonly settings: Record<string, unknown>,
  ) {
    this.serverName = path.basename(spec.command[0] ?? 'lsp');
    this.attach();
  }

  static async start(spec: LspServerSpec, settings: Record<string, unknown> = {}): Promise<LspProcess> {
    const [program, ...args] = spec.command;
    if (!program) throw new Error('lsp: empty server command');
    const env = { ...process.env };
    if (spec.memoryMb) {
      const cap = `--max-old-space-size=${Math.max(128, spec.memoryMb)}`;
      env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} ${cap}`.trim();
    }
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd: spec.root }) as ChildProcessWithoutNullStreams;
    child.stderr.on('data', () => undefined);
    const shell = new LspProcess(child, spec, settings);
    const init = (await shell.request(
      'initialize',
      {
        processId: process.pid,
        rootUri: fileUri(spec.root),
        capabilities: { workspace: { configuration: true, workspaceFolders: true }, textDocument: { references: {} } },
        workspaceFolders: [{ uri: fileUri(spec.root), name: path.basename(spec.root) }],
        initializationOptions: spec.storage ? { storagePath: spec.storage, clearCache: spec.clearCache === true } : {},
      },
      spec.initTimeoutMs ?? 60_000,
    )) as { capabilities?: Record<string, unknown>; serverInfo?: { name?: string } } | undefined;
    const declared = (init?.capabilities ?? {}) as Record<string, unknown>;
    shell.capabilities = {
      references: Boolean(declared.referencesProvider),
      implementation: Boolean(declared.implementationProvider),
      definition: Boolean(declared.definitionProvider),
      usable: Boolean(declared.referencesProvider),
      declared: Object.fromEntries(
        ['referencesProvider', 'implementationProvider', 'definitionProvider', 'callHierarchyProvider', 'typeDefinitionProvider'].map((key) => [key, Boolean(declared[key])]),
      ),
    };
    if (init?.serverInfo?.name) shell.serverName = init.serverInfo.name;
    shell.notify('initialized', {});
    if (Object.keys(settings).length) shell.notify('workspace/didChangeConfiguration', { settings });
    return shell;
  }

  private attach(): void {
    this.child.on('exit', (code, signal) => {
      this.closed = true;
      this.exitReason = signal ? `killed by ${signal}` : `exited with code ${code}`;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.resolve(undefined);
      }
      this.pending.clear();
    });
    this.child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    this.child.stdin.on('error', () => undefined);
  }

  /** Process id of the server, for renicing it below interactive queries. */
  get pid(): number | undefined {
    return this.child.pid;
  }

  get dead(): boolean {
    return this.closed;
  }

  get failure(): string | undefined {
    return this.exitReason;
  }

  /** Median per-request time of the last answers, for the status block. */
  get latency(): { p50: number; p90: number } | undefined {
    if (this.timeouts.length < 5) return undefined;
    const sorted = [...this.timeouts].sort((a, b) => a - b);
    const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!;
    return { p50: Math.round(at(0.5)), p90: Math.round(at(0.9)) };
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const head = this.buffer.indexOf('\r\n\r\n');
      if (head < 0) return;
      const header = this.buffer.subarray(0, head).toString();
      const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1]);
      if (!Number.isFinite(length) || this.buffer.length < head + 4 + length) return;
      const body = this.buffer.subarray(head + 4, head + 4 + length).toString();
      this.buffer = this.buffer.subarray(head + 4 + length);
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(body) as Record<string, unknown>;
      } catch {
        continue;
      }
      this.onMessage(message);
    }
  }

  private onMessage(message: Record<string, unknown>): void {
    const id = message.id as number | undefined;
    const method = message.method as string | undefined;
    if (id !== undefined && method === undefined) {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(message.error ? undefined : message.result);
      return;
    }
    if (id !== undefined && method) {
      // Server → client requests: everything the server needs to keep going is answered from the
      // settings we already hold, and everything else is declined instead of left hanging.
      const result = method === 'workspace/configuration'
        ? ((message.params as { items?: Array<{ section?: string }> })?.items ?? []).map((item) => this.section(item.section))
        : method === 'workspace/workspaceFolders'
          ? [{ uri: fileUri(this.spec.root), name: path.basename(this.spec.root) }]
          : null;
      this.send({ jsonrpc: '2.0', id, result });
      return;
    }
    if (method === 'indexingEnded') {
      this.indexingDone = true;
      this.indexedMs = Date.now() - this.startedAt;
    }
  }

  /** `workspace/configuration` item → the value that section names inside our settings object. */
  private section(name?: string): unknown {
    if (!name) return this.settings;
    let value: unknown = this.settings;
    for (const part of name.split('.')) {
      if (value && typeof value === 'object' && part in (value as Record<string, unknown>)) value = (value as Record<string, unknown>)[part];
      else return undefined;
    }
    return value;
  }

  private send(message: Record<string, unknown>): void {
    if (this.closed) return;
    const body = Buffer.from(JSON.stringify(message));
    try {
      this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
      this.child.stdin.write(body);
    } catch {
      this.closed = true;
    }
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  /**
   * Whether the server declared the capability behind a request. `initialize` is always allowed (it is
   * the answer that creates the capability set); a method without a mapping is allowed, because the
   * gate is about the IDE features a paid edition withholds, not about our own bookkeeping.
   */
  supports(method: string): boolean {
    if (method === 'initialize' || !this.capabilities) return true;
    const capability = METHOD_CAPABILITY[method];
    if (!capability) return true;
    return Boolean(this.capabilities.declared[capability]);
  }

  request(method: string, params: unknown, timeoutMs = this.spec.timeoutMs ?? 5000): Promise<unknown> {
    if (this.closed) return Promise.resolve(undefined);
    // Only declared methods are ever sent: an undeclared one is answered with `-32601` or with an
    // object that is not a location list, and recording that as "no uses" would be a silent lie.
    if (!this.supports(method)) return Promise.resolve(undefined);
    const id = ++this.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(undefined);
      }, Math.max(200, timeoutMs));
      this.pending.set(id, { resolve, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  /**
   * References to the declaration at `file:line:character`, as absolute paths. The document is opened
   * with its text first — a server may answer empty for a file it has not been handed.
   */
  async references(file: string, line: number, character: number, timeoutMs?: number): Promise<LspLocation[] | undefined> {
    if (!this.capabilities?.references) return undefined;
    const absolute = path.isAbsolute(file) ? file : path.join(this.spec.root, file);
    this.ensureOpen(absolute);
    const started = Date.now();
    const answer = (await this.request(
      'textDocument/references',
      {
        textDocument: { uri: fileUri(absolute) },
        position: { line: Math.max(0, line - 1), character: Math.max(0, character) },
        context: { includeDeclaration: false },
      },
      timeoutMs,
    )) as Array<{ uri: string; range: { start: { line: number; character: number } } }> | undefined;
    if (answer) this.timeouts.push(Date.now() - started);
    if (answer === undefined) return undefined;
    return answer.map((location) => ({
      file: uriToPath(location.uri),
      line: location.range.start.line + 1,
      character: location.range.start.character,
    }));
  }

  private ensureOpen(absolute: string): void {
    if (this.opened.has(absolute)) return;
    let text: string;
    try {
      text = fs.readFileSync(absolute, 'utf8');
    } catch {
      return;
    }
    this.notify('textDocument/didOpen', {
      textDocument: { uri: fileUri(absolute), languageId: languageOf(absolute) ?? 'plaintext', version: 1, text },
    });
    this.opened.add(absolute);
  }

  /** Drops open documents: a long pass over a large repo would otherwise pin every file's text. */
  closeDocuments(keep = 0): void {
    const files = [...this.opened];
    for (const file of files.slice(0, Math.max(0, files.length - keep))) {
      this.notify('textDocument/didClose', { textDocument: { uri: fileUri(file) } });
      this.opened.delete(file);
    }
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    try {
      await this.request('shutdown', null, 2000);
      this.notify('exit', null);
    } catch {
      /* the server may already be gone */
    }
    const child = this.child;
    this.closed = true;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  /** Rough resident memory of the server process, in MB (own process group where the OS allows it). */
  memoryMb(): number | undefined {
    const pid = this.child.pid;
    if (!pid) return undefined;
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const kb = Number(/VmRSS:\s*(\d+)\s*kB/.exec(status)?.[1]);
      return Number.isFinite(kb) ? Math.round(kb / 1024) : undefined;
    } catch {
      return undefined;
    }
  }
}

export function defaultSettings(serverName: string, memoryMb?: number): Record<string, unknown> {
  if (serverName.includes('intelephense')) {
    return {
      intelephense: {
        files: {
          maxSize: 3_000_000,
          exclude: ['**/.*/**', '**/.*', '**/node_modules/**', '**/vendor/**', '**/runtime/**', '**/backend/web/phpma/**', '**/frontend/web/**'],
        },
        environment: { ...(memoryMb ? { memoryLimit: `${memoryMb}M` } : {}) },
        telemetry: { enabled: false },
        diagnostics: { enable: false },
      },
    };
  }
  return {};
}

/** Where a server's own index lives: inside DATA_DIR when we know it, so a restart reuses it. */
export function defaultStorage(dataDir: string, project: string, server: string): string {
  return path.join(dataDir, '.code-lsp', `${project}-${server.replace(/[^a-z0-9_.-]/gi, '_')}`);
}

export function defaultExcludes(): string[] {
  return ['/vendor/', 'backend/web/phpma', '/runtime/'];
}

export function homeDir(): string {
  return os.homedir();
}
