/**
 * Provider "typed resolver: phpstan".
 *
 * Runs PHPStan with a rule that writes every call site with the receiver type (see
 * `scripts/bench/phpstan/`), maps each site to `seed` (the receiver's class) and `owner` (the class the
 * call is written in), and puts the result into the typed store. Everything stays outside the analysed
 * repository: the analyser, its cache and its output live where the command says, and the repository is
 * only read.
 *
 * A docblock the analyser itself reports as contradicting the native type is downgraded to
 * `phpdoc-mismatch`: the site keeps its place, but it is worth the name-only weight.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { TypedEdgeStore, TypedSite, TypedSource, TypedStatus } from './typed-store.js';

export interface PhpstanConfig {
  /** `false` turns the provider off without removing its settings. */
  enabled?: boolean;
  /**
   * argv of the run, e.g. `["docker","run","--rm","-v","/repo:/repo:ro","-v","/tools:/tools",
   * "php:7.4-cli","php","/tools/vendor/bin/phpstan","analyse",…]`. The repository is expected to be
   * mounted read-only and the cache to live outside it.
   */
  command?: string[];
  /** File the rule writes its JSONL to (inside the mounted tools volume). */
  rowsPath?: string;
  /** PHPStan `--error-format=json` output, for the docblock contradictions. */
  errorsPath?: string;
  /** Working directory of the command (default: the repository root). */
  cwd?: string;
  /** Milliseconds before the run is killed (default 30 min). */
  timeoutMs?: number;
  /** How many files the run covered, for the status line. */
  files?: number;
}

export type TypedState = 'off' | 'running' | 'ready' | 'error';

export interface TypedResolverStatus extends TypedStatus {
  state: TypedState;
  running: boolean;
  error?: string;
}

/** `common\models::Workspace` and `common\models\Workspace` are the same class. */
export function normalizeClass(name: string): string {
  return name
    .replace(/^\\+/, '')
    .replace(/::/g, '\\')
    .toLowerCase();
}

/** Messages that say the docblock and the code disagree — the analyser is the witness, not us. */
const MISMATCH = /PHPDoc tag[^\n]*(incompatible|does not accept|is not (a )?subtype)|does not accept (static|this)|PHPDoc (type|tag)[^\n]*expected/i;

export interface ResolverOptions {
  project: string;
  root: string;
  config: PhpstanConfig;
  store: TypedEdgeStore;
  /** codegraph id of a class by its fully qualified name, whatever the separator. */
  resolveClass: (qualifiedName: string) => string | undefined;
  /** Class ids whose span contains this relative file and line. */
  ownerAt: (file: string, line: number) => string | undefined;
}

export class PhpstanResolver {
  private state: TypedState = 'off';
  private error?: string;
  private running?: Promise<void>;
  private lastRows = 0;

  constructor(private readonly options: ResolverOptions) {}

  status(): TypedResolverStatus {
    if (this.options.config.enabled === false) return { state: 'off', running: false, ...this.options.store.stats() };
    return {
      state: this.state,
      running: Boolean(this.running),
      ...(this.error ? { error: this.error } : {}),
      ...this.options.store.stats(),
    };
  }

  /** Runs the analyser once and replaces the provider's edges. Resolves when the store is current. */
  refresh(): Promise<void> {
    if (this.options.config.enabled === false) {
      this.state = 'off';
      return Promise.resolve();
    }
    if (this.running) return this.running;
    this.running = (async () => {
      this.state = 'running';
      this.error = undefined;
      try {
        await this.run();
        this.state = 'ready';
      } catch (error) {
        this.state = 'error';
        this.error = error instanceof Error ? error.message : String(error);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private async run(): Promise<void> {
    const config = this.options.config;
    const command = config.command;
    if (!command?.length) throw new Error('typed.phpstan: no command configured');
    const started = Date.now();
    await this.execute(command, config.cwd ?? this.options.root, config.timeoutMs ?? 30 * 60_000);
    const rowsFile = config.rowsPath;
    if (!rowsFile) throw new Error('typed.phpstan: no rowsPath configured');
    const rows = fs.existsSync(rowsFile) ? fs.readFileSync(rowsFile, 'utf8').trim().split('\n').filter(Boolean) : [];
    const mismatches = this.readMismatches(config.errorsPath);
    const seen = new Set<string>();
    const edges: TypedSite[] = [];
    for (const line of rows) {
      let parsed: unknown[];
      try {
        parsed = JSON.parse(line) as unknown[];
      } catch {
        continue;
      }
      const [file, at, , member, receiver, declaring, source] = parsed as [string, number, string, string, string, string, TypedSource];
      if (!file || !member) continue;
      const relative = path.isAbsolute(file) ? path.relative(this.options.root, file) : file;
      if (relative.startsWith('..')) continue;
      const seed = this.options.resolveClass(declaring || receiver);
      if (!seed) continue;
      const owner = this.options.ownerAt(relative, at);
      if (!owner || owner === seed) continue;
      const key = `${seed}\0${owner}\0${relative}\0${at}\0${member}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const downgraded = mismatches.has(`${relative}:${at}`);
      const kind: TypedSource = downgraded ? 'phpdoc-mismatch' : source === 'native' || source === 'inferred' ? source : 'phpdoc';
      edges.push({ seed, owner, source: kind, file: relative, line: at, member });
    }
    this.options.store.replace({ rows: edges, runAt: new Date().toISOString(), runMs: Date.now() - started, files: config.files ?? 0 });
    this.lastRows = edges.length;
  }

  /** `file:line` of every site the analyser says has a docblock that contradicts the code. */
  private readMismatches(errorsPath?: string): Set<string> {
    const out = new Set<string>();
    if (!errorsPath || !fs.existsSync(errorsPath)) return out;
    let parsed: { files?: Record<string, { messages?: Array<{ message?: string; line?: number }> }> };
    try {
      parsed = JSON.parse(fs.readFileSync(errorsPath, 'utf8')) as typeof parsed;
    } catch {
      return out;
    }
    for (const [file, entry] of Object.entries(parsed.files ?? {})) {
      const relative = path.isAbsolute(file) ? path.relative(this.options.root, file) : file;
      for (const message of entry.messages ?? []) {
        if (!message.message || !MISMATCH.test(message.message)) continue;
        if (typeof message.line === 'number') out.add(`${relative}:${message.line}`);
      }
    }
    return out;
  }

  private execute(command: string[], cwd: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(command[0]!, command.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        if (stderr.length > 20000) stderr = stderr.slice(-20000);
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`typed.phpstan: killed after ${timeoutMs} ms`));
      }, timeoutMs);
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      // PHPStan exits non-zero when it reports any error at all; that is normal for this run, so the
      // exit code alone is not a failure — only a spawn error or a timeout is.
      child.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
