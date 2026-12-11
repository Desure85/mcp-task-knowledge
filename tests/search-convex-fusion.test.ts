import { describe, it, expect, afterEach } from 'vitest';
import { fuseRankings, fusionAlpha } from '../src/search/index.js';

const hit = (id: string, score: number) => ({ id, score, item: { id } });

// One clear vector winner vs several BM25 hits that share query words: RRF buries the winner.
const lexical = [hit('a', 9), hit('b', 8.5), hit('c', 8), hit('d', 7.5), hit('w', 4.7)];
const semantic = [hit('w', 0.8), hit('a', 0.45), hit('b', 0.44), hit('c', 0.43), hit('d', 0.42)];

afterEach(() => {
  delete process.env.SEARCH_FUSION;
  delete process.env.SEARCH_FUSION_ALPHA;
});

describe('convex score fusion', () => {
  it('keeps RRF ordering by default', () => {
    expect(fuseRankings(lexical, semantic, 5).map((r) => r.id)).toEqual(['a', 'b', 'w', 'c', 'd']);
  });

  it('ranks a clear vector winner higher with convex fusion than with RRF', () => {
    const rrfRank = fuseRankings(lexical, semantic, 5).findIndex((r) => r.id === 'w');
    process.env.SEARCH_FUSION = 'convex';
    const convexRank = fuseRankings(lexical, semantic, 5).findIndex((r) => r.id === 'w');
    expect(convexRank).toBeLessThan(rrfRank);
  });

  it('lifts a clear vector winner into the top three with SEARCH_FUSION=convex', () => {
    process.env.SEARCH_FUSION = 'convex';
    const ranked = fuseRankings(lexical, semantic, 3);
    expect(ranked.map((r) => r.id)).toContain('w');
    expect(ranked[0].score).toBe(1);
    expect(ranked.find((r) => r.id === 'w')?.bm25Score).toBe(4.7);
  });

  it('alpha 0 ranks by BM25 alone and alpha 1 by the vector alone', () => {
    process.env.SEARCH_FUSION = 'convex';
    process.env.SEARCH_FUSION_ALPHA = '0';
    expect(fuseRankings(lexical, semantic, 1)[0].id).toBe('a');
    process.env.SEARCH_FUSION_ALPHA = '1';
    expect(fuseRankings(lexical, semantic, 1)[0].id).toBe('w');
  });

  it('clamps and defaults the alpha', () => {
    process.env.SEARCH_FUSION_ALPHA = '7';
    expect(fusionAlpha()).toBe(1);
    process.env.SEARCH_FUSION_ALPHA = 'abc';
    expect(fusionAlpha()).toBe(0.5);
  });
});
