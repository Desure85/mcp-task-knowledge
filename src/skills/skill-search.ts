/**
 * Search over skill packages: every indexable attachment becomes one document, so a hit always
 * names the skill and the file it came from.
 *
 * Text attachments (`references/*.md`, README, templates, `SKILL.md`) are indexed in full; scripts
 * are indexed by path plus their first lines; binary attachments are not indexed at all. The corpus
 * is cached per store and rebuilt only when a package file hash changes.
 */

import fs from 'node:fs';
import { bm25Search } from '../search/bm25.js';
import type { SkillPackageStore } from './skill-package.js';
import { resolveSkillPackagePath } from './skill-package.js';
import { classifySkillAttachment, type SkillAttachmentKind } from './skill-attachments.js';

export interface SkillSearchHit {
  skill: string;
  file: string;
  kind: SkillAttachmentKind;
  score: number;
  confidence: number;
}

interface SkillSearchDoc {
  id: string;
  text: string;
  item: { skill: string; file: string; kind: SkillAttachmentKind };
}

interface CacheEntry {
  signature: string;
  docs: SkillSearchDoc[];
}

const cache = new Map<string, CacheEntry>();

function signatureOf(store: SkillPackageStore): string {
  return store
    .list()
    .map((pkg) => `${pkg.name}:${pkg.files.map((file) => `${file.path}@${file.sha256}`).join(',')}`)
    .join(';');
}

export function skillSearchDocs(store: SkillPackageStore): SkillSearchDoc[] {
  const signature = signatureOf(store);
  const cached = cache.get(store.root);
  if (cached && cached.signature === signature) return cached.docs;
  const docs: SkillSearchDoc[] = [];
  for (const summary of store.list()) {
    const pkg = store.read(summary.name);
    for (const file of pkg.files) {
      const bytes = fs.readFileSync(resolveSkillPackagePath(pkg.root, file.path));
      const attachment = classifySkillAttachment(file.path, bytes);
      if (attachment.indexText === null) continue;
      docs.push({
        id: `${pkg.name}/${file.path}`,
        text: `${pkg.name}\n${attachment.indexText}`,
        item: { skill: pkg.name, file: file.path, kind: attachment.kind },
      });
    }
  }
  cache.set(store.root, { signature, docs });
  return docs;
}

export function searchSkillPackages(
  store: SkillPackageStore,
  query: string,
  options: { limit?: number; skill?: string } = {},
): SkillSearchHit[] {
  const docs = skillSearchDocs(store).filter((doc) => !options.skill || doc.item.skill === options.skill);
  return bm25Search(docs, query, { limit: options.limit ?? 10 }).map((result) => ({
    skill: result.item.skill,
    file: result.item.file,
    kind: result.item.kind,
    score: result.score,
    confidence: result.bm25Confidence ?? 0,
  }));
}
