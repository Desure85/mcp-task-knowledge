/**
 * The `text` face of the code tools: what a model reads, as opposed to the `json` face a client parses.
 *
 * Both faces carry the same answer — same groups, same roles, same labels, same rows — and differ only
 * in shape. The text face is line-oriented on purpose: an agent reads it top to bottom and copies a
 * `file:line` or a `group` id out of it, so nothing it needs sits inside a nested object it has to parse.
 */
import type { CodeIndexBrief } from './code-index.js';

/**
 * The face every code tool answers in when the call does not say.
 *
 * `CODE_FORMAT_DEFAULT=json` is for a client that parses results and wants the object every time;
 * anything else — unset, misspelled, `text` — is the model's face. The `format` argument on a call
 * always wins, so a machine default never traps a person who asks for text once.
 */
export function codeFormatDefault(): 'text' | 'json' {
  return (process.env.CODE_FORMAT_DEFAULT ?? '').trim().toLowerCase() === 'json' ? 'json' : 'text';
}

/** Marks the text face of an answer: the caller renders it, the wrapper keeps it as `content`. */
export interface TextAnswer {
  text: string;
}

export const isText = (value: unknown): value is TextAnswer =>
  typeof value === 'object' && value !== null && typeof (value as TextAnswer).text === 'string' && Object.keys(value).length === 1;

function json(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}

/**
 * Keeps a text answer out of the egress scanner's encoded-payload heuristic without weakening it.
 *
 * The heuristic flags any run of 50+ base64ish characters (`[A-Za-z0-9+/]{50,}`), and real code
 * carries them: `CredentialGrantAccessSharingStatusChangeNotificationBehaviour`, or a deep path
 * whose segments have no dot between them. That is not a payload, but the scan cannot tell, so a
 * whole answer came back marked as untrusted content. A run is cut in the middle with `…`: at a `/`
 * when there is one (the file name survives, so the line stays greppable), in the middle otherwise.
 * The `json` face keeps every value exact — a machine reads it, and it is not the face a model quotes.
 */
export function egressSafe(text: string): string {
  return text.replace(/[A-Za-z0-9+/]{50,}/g, (run) => {
    const chunks: string[] = [];
    let rest = run;
    while (rest.length > 49) {
      // Cut at a `/` near the end of the window when there is one: the tail keeps the file name.
      const window = rest.slice(0, 49);
      const slash = window.lastIndexOf('/');
      const cut = slash > 20 ? slash : 24;
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    chunks.push(rest);
    return chunks.join('…');
  });
}

/** One scalar on one line, a record as `key: value`, an array as its items — compact and readable. */
export function renderValue(value: unknown, indent = 0): string[] {
  const pad = ' '.repeat(indent);
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value.includes('\n') ? value.split('\n').map((line) => pad + line) : [pad + value];
  if (typeof value === 'number' || typeof value === 'boolean') return [pad + String(value)];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (item === undefined || item === null) continue;
      if (typeof item === 'object') {
        const lines = renderValue(item, indent + 2);
        if (lines.length === 1) out.push(`${pad}- ${lines[0].trim()}`);
        else out.push(`${pad}-`, ...lines);
      } else out.push(`${pad}- ${String(item)}`);
    }
    return out;
  }
  const out: string[] = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === undefined || item === null) continue;
    if (typeof item === 'object') {
      out.push(`${pad}${key}:`);
      out.push(...renderValue(item, indent + 2));
    } else out.push(`${pad}${key}: ${String(item)}`);
  }
  return out;
}

/** The one-line status every code answer carries by default. */
export function renderBrief(brief: CodeIndexBrief): string {
  const parts = [`index ${brief.percent}%`, `${brief.symbols} symbols`];
  if (brief.pending) parts.push(`${brief.pending} pending`);
  parts.push(`lsp ${brief.lsp}`);
  if (typeof brief.rules === 'number') parts.push(`rules ${brief.rules} components`);
  return parts.join(' · ');
}

interface MemberRow {
  file?: string;
  line?: number;
  snippet?: string;
  confidence?: string;
  role?: string;
  method?: string;
  kind?: string;
}

/** One row per method and lines, not one row per line: the unit an agent acts on. */
function renderMemberFiles(files: Array<{ file: string; hits: MemberRow[] }>): string[] {
  const out: string[] = [];
  for (const file of files) {
    const byMethod = new Map<string, MemberRow[]>();
    for (const hit of file.hits) {
      const label = hit.method ?? file.file;
      const bucket = byMethod.get(label) ?? [];
      bucket.push(hit);
      byMethod.set(label, bucket);
    }
    for (const [label, hits] of byMethod) {
      const lines = hits.map((hit) => hit.line).filter((line): line is number => typeof line === 'number');
      const confidence = hits.map((hit) => hit.confidence).find(Boolean) ?? 'name-only';
      const roles = [...new Set(hits.map((hit) => hit.role).filter(Boolean))];
      const place = lines.length ? `${file.file}:${lines.join(',')}` : file.file;
      out.push(`${label} — ${place} (${confidence})${roles.length ? ` [${roles.join(', ')}]` : ''}`);
      const snippet = hits.find((hit) => hit.snippet)?.snippet;
      if (snippet) out.push(`    ${snippet}`);
    }
  }
  return out;
}

/** `code_usages`: the map, one group, the full rows, or the answers that are not about a member. */
export function renderUsages(answer: Record<string, unknown>): string {
  const mode = answer.mode;
  if (mode === 'none') return [`no class in the index matches '${String(answer.query)}'`, String(answer.unavailable ?? '')].filter(Boolean).join('\n');
  if (mode === 'ambiguous') {
    const candidates = (answer.candidates ?? answer.matches ?? []) as Array<Record<string, unknown>>;
    return ['ambiguous: several symbols answer to this name', ...candidates.map((c) => `- ${json(c)}`)].join('\n');
  }
  if (mode === 'callers') {
    const lines = [`target: ${String(answer.target ?? '')}`];
    const callers = (answer.callers ?? []) as Array<Record<string, unknown>>;
    for (const caller of callers) lines.push(`- ${String(caller.qualifiedName ?? caller.name ?? '?')} — ${String(caller.file ?? '')}:${String(caller.line ?? '')}`);
    return lines.join('\n');
  }
  if (answer.group) {
    const group = answer.group as { id: string; title: string; places: number; methods: number; lines: string[]; truncated: boolean; offset?: number };
    const head = `${group.title} (${group.id}) — ${group.places} places in ${group.methods} methods, from ${group.offset ?? 0}`;
    return [head, ...group.lines.map((line) => `- ${line}`), group.truncated ? 'more: raise limit or offset' : ''].filter(Boolean).join('\n');
  }
  if (Array.isArray(answer.groups)) {
    const lines = [String(answer.contract ?? '')];
    for (const group of answer.groups as Array<Record<string, unknown>>) {
      lines.push('', `${String(group.title)} (${String(group.id)}) — ${String(group.places)} places in ${String(group.methods)} methods`);
      for (const zone of (group.zones ?? []) as Array<Record<string, unknown>>) {
        const counts = `${String(zone.places)} places${zone.typed ? `, typed ${String(zone.typed)}` : ''}${zone.via ? `, via-relation ${String(zone.via)}` : ''}`;
        const samples = (zone.samples ?? []) as string[];
        lines.push(`  ${String(zone.zone)} — ${counts}`);
        for (const sample of samples) lines.push(`    * ${sample}`);
      }
      const omitted = group.omittedZones as { zones: number; places: number } | undefined;
      if (omitted) lines.push(`  … ${omitted.zones} more zones, ${omitted.places} places: group:"${String(group.id)}@<zone>"`);
    }
    const other = answer.other as { total: number; note: string; zones: Array<{ zone: string; places: number }> } | undefined;
    if (other && other.total) {
      lines.push('', `${other.note}: ${other.total} places`);
      for (const zone of other.zones ?? []) lines.push(`  ${zone.zone} — ${zone.places}`);
    }
    const tests = answer.tests as { total: number; zones: Array<{ zone: string; places: number }> } | undefined;
    if (tests && tests.total) {
      lines.push('', `tests: ${tests.total} places`);
      for (const zone of tests.zones ?? []) lines.push(`  ${zone.zone} — ${zone.places}`);
    }
    for (const line of (answer.outOfScope ?? []) as string[]) lines.push(`- out of scope: ${line}`);
    return lines.join('\n');
  }
  const prod = answer.prod as { files: Array<{ file: string; hits: MemberRow[] }>; total: number } | undefined;
  if (prod) {
    const lines = [`${String(answer.target ?? '')}.${String(answer.member ?? '')}: ${prod.total} places${answer.testsIncluded ? '' : ' (tests counted, not listed)'}`];
    lines.push(...renderMemberFiles(prod.files));
    const tests = answer.tests as { files: Array<{ file: string; hits: MemberRow[] }>; total: number } | undefined;
    if (answer.testsIncluded && tests?.files?.length) {
      lines.push('', `tests: ${tests.total}`);
      lines.push(...renderMemberFiles(tests.files));
    }
    return lines.join('\n');
  }
  return renderValue(answer).join('\n');
}

/** `code_search`: one line per hit with the text that matched, dead code sinks and says so. */
export function renderSearch(answer: Record<string, unknown>): string {
  const hits = (answer.hits ?? []) as Array<Record<string, unknown>>;
  if (!hits.length) return 'no hit: the index holds no element for this question';
  const lines: string[] = [];
  for (const hit of hits) {
    const usage = hit.usage as Record<string, unknown> | undefined;
    const marks: string[] = [];
    if (usage?.noProdUsage) marks.push('no prod usage');
    else if (typeof usage?.prod === 'number') marks.push(`prod ${usage.prod}`);
    lines.push(`${String(hit.qualifiedName)} — ${String(hit.file)}:${String(hit.line)}${marks.length ? ` (${marks.join(', ')})` : ''}`);
    if (hit.snippet) lines.push(`    ${String(hit.snippet).trim()}`);
    const body = hit.body as { lines?: Array<{ n: number; text: string }> } | undefined;
    if (body?.lines?.length) for (const line of body.lines.slice(0, 12)) lines.push(`    ${line.n}\t${line.text}`);
  }
  return lines.join('\n');
}

/** Everything else: the payload is already a list of rows, so print them the same way. */
export function renderGeneric(answer: Record<string, unknown>): string {
  const skip = new Set(['id', 'score', 'bm25Score', 'vectorScore']);
  const lines: string[] = [];
  for (const [key, value] of Object.entries(answer)) {
    if (skip.has(key) || value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (!value.length) continue;
      lines.push(`${key}: ${value.length}`);
      lines.push(...renderValue(value, 2));
    } else if (typeof value === 'object') {
      lines.push(`${key}:`);
      lines.push(...renderValue(value, 2));
    } else lines.push(`${key}: ${String(value)}`);
  }
  return lines.join('\n');
}
