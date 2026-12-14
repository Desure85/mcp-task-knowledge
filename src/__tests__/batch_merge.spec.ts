import { describe, expect, it } from 'vitest';
import { mergeBatchHits, type CodeHit } from '../code/code-index.js';

function hit(id: string, file: string, line = 1): CodeHit {
  return {
    id,
    qualifiedName: id,
    kind: 'method',
    file,
    line,
    score: 0,
    bm25Score: 0,
    vectorScore: 0,
    calledBy: 0,
  };
}

describe('mergeBatchHits (one batched code_search)', () => {
  it('keeps the aspect order for a single list and normalises scores to the best hit', () => {
    const fused = mergeBatchHits([[hit('a', 'A.php'), hit('b', 'B.php')]], 5);
    expect(fused.map((h) => h.id)).toEqual(['a', 'b']);
    expect(fused[0]!.score).toBeCloseTo(1);
    expect(fused[1]!.score).toBeLessThan(1);
  });

  it('a hit that two aspects agree on outranks a single-aspect hit', () => {
    const fused = mergeBatchHits(
      [[hit('shared', 'S.php'), hit('onlyA', 'A.php')], [hit('shared', 'S.php'), hit('onlyB', 'B.php')]],
      5,
    );
    expect(fused[0]!.id).toBe('shared');
  });

  it('spreads across files before repeating a file', () => {
    // A.php holds ranks 1 and 2 of the first aspect; B.php is the second aspect's top hit.
    const fused = mergeBatchHits([[hit('a1', 'A.php'), hit('a2', 'A.php')], [hit('b1', 'B.php')]], 2);
    expect(fused.map((h) => h.file)).toEqual(['A.php', 'B.php']);
  });

  it('still fills the tail with a repeated file when distinct files run out', () => {
    const fused = mergeBatchHits([[hit('a1', 'A.php'), hit('a2', 'A.php')]], 2);
    expect(fused.map((h) => h.id)).toEqual(['a1', 'a2']);
  });

  it('respects the limit and drops nothing below it from the input order', () => {
    const fused = mergeBatchHits([[hit('a', 'A.php'), hit('b', 'B.php'), hit('c', 'C.php')]], 2);
    expect(fused).toHaveLength(2);
    expect(fused.map((h) => h.id)).toEqual(['a', 'b']);
  });

  it('is empty for no lists', () => {
    expect(mergeBatchHits([], 10)).toEqual([]);
  });
});
