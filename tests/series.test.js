import { describe, expect, it } from 'vite-plus/test';
import { orderSeries } from '../src/lib/localArticles.js';

describe('orderSeries', () => {
  it('trie par series_part, puis par date, les articles sans rang en dernier', () => {
    const out = orderSeries([
      { slug: 'sans-rang-ancien', seriesPart: null, date: '2026-01-01' },
      { slug: 'deux', seriesPart: 2, date: '2026-01-01' },
      { slug: 'un', seriesPart: 1, date: '2026-09-01' },
      { slug: 'sans-rang-recent', seriesPart: null, date: '2026-12-01' },
    ]);
    expect(out.map(a => a.slug)).toEqual(['un', 'deux', 'sans-rang-ancien', 'sans-rang-recent']);
  });

  it('ne modifie pas le tableau reçu', () => {
    const input = [
      { slug: 'b', seriesPart: 2 },
      { slug: 'a', seriesPart: 1 },
    ];
    orderSeries(input);
    expect(input[0].slug).toBe('b');
  });
});
