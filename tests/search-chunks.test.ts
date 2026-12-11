import { describe, it, expect } from 'vitest';
import { chunkItems, mergeChunkScores, sectionChunks } from '../src/search/index.js';

const hit = (id: string, score: number) => ({ id, score, item: { id } });

describe('section chunks', () => {
  it('splits by headings and prefixes each chunk with the title and heading path', () => {
    const chunks = sectionChunks('Guide', 'intro\n\n## Install\nsteps\n### Docker\nrun it');
    expect(chunks).toEqual(['Guide\nintro', 'Guide › Install\nsteps', 'Guide › Install › Docker\nrun it']);
  });

  it('packs paragraphs up to maxChars per chunk', () => {
    const body = ['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60)].join('\n\n');
    expect(sectionChunks('T', body, 100)).toHaveLength(3);
  });

  it('falls back to the title for an empty doc', () => {
    expect(sectionChunks('Only title', '')).toEqual(['Only title']);
  });

  it('numbers chunk ids per doc and carries tags on the first chunk', () => {
    const items = chunkItems({ id: 'd1', title: 'T', content: 'x\n## A\ny', tags: ['k8s'] });
    expect(items.map((i) => i.id)).toEqual(['d1#0', 'd1#1']);
    expect(items[0].text).toContain('k8s');
    expect(items[1].text).not.toContain('k8s');
  });
});

describe('mergeChunkScores', () => {
  it('takes the best of the whole-doc score and its chunks', () => {
    const merged = mergeChunkScores([hit('a', 0.6), hit('b', 0.5)], [hit('b#3', 0.9), hit('b#1', 0.4), hit('a#0', 0.55)]);
    expect(merged.map((r) => [r.id, r.score])).toEqual([['b', 0.9], ['a', 0.6]]);
  });

  it('keeps docs whose chunks are not encoded yet', () => {
    expect(mergeChunkScores([hit('a', 0.6)], []).map((r) => r.id)).toEqual(['a']);
  });
});
