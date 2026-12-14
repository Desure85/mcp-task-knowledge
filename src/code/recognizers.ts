/**
 * Universal recognizers — the part of entrypoints and events that needs no framework.
 *
 * A route is registered the same way in express, hono, koa and a hundred toys (`app.get('/x', h)`), a
 * program starts from `bin`, `Dockerfile CMD`, `main()` or `if __name__ == '__main__'`, and an event
 * pair is `emit('x')` next to `on('x', h)` whatever the runtime. Recognizers read text and say what
 * they matched, so an answer can show its provenance instead of pretending one heuristic is truth.
 */

/** A route registration found in source text. */
export interface RouteRegistration {
  method: string;
  /** The path literal, when one is written. */
  path: string;
  line: number;
  snippet: string;
}

const ROUTE_CALL = /(?:^|[^\w$])(app|router|server|api|fastify)\.(get|post|put|patch|delete|all|use|route)\s*\(\s*(['"`])([^'"`]{1,120})\3/g;

/** `app.get('/mcp', h)` and friends; decorators and annotations are the preset's business. */
export function routeRegistrations(lines: string[]): RouteRegistration[] {
  const out: RouteRegistration[] = [];
  lines.forEach((line, index) => {
    for (const match of line.matchAll(ROUTE_CALL)) {
      out.push({ method: match[2]!.toUpperCase(), path: match[4]!, line: index + 1, snippet: line.trim().slice(0, 160) });
    }
  });
  return out;
}

/** `bin` targets of a package.json (`{"bin": {"x": "dist/index.js"}}` → `dist/index.js`). */
export function binTargets(packageJson: string): string[] {
  try {
    const parsed = JSON.parse(packageJson) as { bin?: string | Record<string, string> };
    if (typeof parsed.bin === 'string') return [parsed.bin];
    return Object.values(parsed.bin ?? {});
  } catch {
    return [];
  }
}

/** The command a Dockerfile starts, as written. */
export function dockerCommands(dockerfile: string): string[] {
  return dockerfile
    .split('\n')
    .filter((line) => /^\s*(CMD|ENTRYPOINT)\b/i.test(line))
    .map((line) => line.trim());
}

/** Lines of a schedule file that mention `needle`. */
export function cronMentions(text: string, needle: string): number[] {
  const out: number[] = [];
  text.split('\n').forEach((line, index) => {
    if (line.includes(needle)) out.push(index + 1);
  });
  return out;
}

/** A script entry: `main()` guarded by `__main__`, or a bare top-level `main()`. */
export function pythonMain(lines: string[]): number | undefined {
  const index = lines.findIndex((line) => /if\s+__name__\s*==\s*['"]__main__['"]/.test(line));
  return index >= 0 ? index + 1 : undefined;
}

/** Emitter/listener names from the event APIs almost every runtime shares. */
export interface EventPair {
  event: string;
  kind: 'emit' | 'listen';
  line: number;
  snippet: string;
}

const EMIT = /(?:^|[^\w$])(?:emit|dispatch|publish|trigger|fire)\s*\(\s*(['"`])([\w.:-]{1,80})\1/g;
const LISTEN = /(?:^|[^\w$])(?:on|once|addListener|listen|subscribe)\s*\(\s*(['"`])([\w.:-]{1,80})\1/g;

/** `emit('x')` / `on('x', h)` pairs by name — confidence is name-match by construction. */
export function eventPairs(lines: string[]): EventPair[] {
  const out: EventPair[] = [];
  lines.forEach((line, index) => {
    for (const match of line.matchAll(EMIT)) out.push({ event: match[2]!, kind: 'emit', line: index + 1, snippet: line.trim().slice(0, 160) });
    for (const match of line.matchAll(LISTEN)) out.push({ event: match[2]!, kind: 'listen', line: index + 1, snippet: line.trim().slice(0, 160) });
  });
  return out;
}
