/**
 * Attachment classification shared by deploy (script policy) and search (index content).
 *
 * A skill package may contain executable attachments (`scripts/*`, anything with a shebang),
 * text attachments (`references/*.md`, README, templates) and binaries (`.pyc`, images). Deploy
 * needs to know which files are scripts so it can gate them behind `allowScripts`; search needs
 * to know what may be indexed at all and how much of a script is worth indexing.
 */

export type SkillAttachmentKind = 'skill-md' | 'reference' | 'script' | 'other' | 'binary';

export interface SkillAttachment {
  kind: SkillAttachmentKind;
  /** Decoded text, or null for a binary attachment. */
  text: string | null;
  /** Text that search may index: whole text for documents, path + first lines for scripts. */
  indexText: string | null;
}

/** How many leading lines of a script are searchable (path is always included). */
export const SCRIPT_INDEX_LINES = 40;

export function decodeUtf8(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function isScriptPath(relative: string): boolean {
  return relative === 'scripts' || relative.startsWith('scripts/');
}

/** A file is a script when it lives under `scripts/` or starts with a shebang line. */
export function isScriptAttachment(relative: string, text: string | null): boolean {
  if (isScriptPath(relative)) return true;
  return text !== null && /^#!/.test(text);
}

export function classifySkillAttachment(relative: string, bytes: Buffer): SkillAttachment {
  const text = decodeUtf8(bytes);
  if (text === null) return { kind: 'binary', text: null, indexText: null };
  if (isScriptAttachment(relative, text)) {
    const head = text.split('\n').slice(0, SCRIPT_INDEX_LINES).join('\n');
    return { kind: 'script', text, indexText: `${relative}\n${head}` };
  }
  if (relative === 'SKILL.md') return { kind: 'skill-md', text, indexText: text };
  if (/^references?\//.test(relative)) return { kind: 'reference', text, indexText: text };
  return { kind: 'other', text, indexText: text };
}
