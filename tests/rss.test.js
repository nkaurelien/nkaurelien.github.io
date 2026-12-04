import { describe, expect, it } from 'vite-plus/test';
import { buildRssFeed, escapeXml } from '../src/lib/rss.js';

const site = 'https://blog.example.com';
const opts = { site, title: 'Blog & co', description: 'Des <notes>' };

describe('escapeXml', () => {
  it('échappe les cinq caractères réservés', () => {
    expect(escapeXml(`<a href="x">Tom & Jerry's</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&apos;s&lt;/a&gt;');
  });
});

describe('buildRssFeed', () => {
  const articles = [
    { slug: 'ancien', title: 'Ancien', date: '2026-01-01T00:00:00.000Z' },
    {
      slug: 'recent',
      title: 'Le socket `:ro` & Docker',
      date: '2026-09-20T00:00:00.000Z',
      excerpt: 'Un <b>résumé</b>',
      categories: ['Sécurité', 'DevOps'],
      author: 'Moi',
    },
  ];
  const xml = buildRssFeed(articles, opts);

  it('produit un canal RSS 2.0 avec lien self', () => {
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<title>Blog &amp; co</title>');
    expect(xml).toContain('<description>Des &lt;notes&gt;</description>');
    expect(xml).toContain('<atom:link href="https://blog.example.com/rss.xml" rel="self" type="application/rss+xml" />');
    expect(xml).toContain('<language>fr</language>');
  });

  it('trie du plus récent au plus ancien, liens absolus avec slash final', () => {
    expect(xml.indexOf('/fr/blog/recent/')).toBeLessThan(xml.indexOf('/fr/blog/ancien/'));
    expect(xml).toContain('<guid isPermaLink="true">https://blog.example.com/fr/blog/recent/</guid>');
  });

  it('échappe titre et résumé, ajoute date, auteur et catégories', () => {
    expect(xml).toContain('<title>Le socket `:ro` &amp; Docker</title>');
    expect(xml).toContain('<description>Un &lt;b&gt;résumé&lt;/b&gt;</description>');
    expect(xml).toContain('<pubDate>Sun, 20 Sep 2026 00:00:00 GMT</pubDate>');
    expect(xml).toContain('<dc:creator>Moi</dc:creator>');
    expect(xml).toContain('<category>Sécurité</category>');
    expect(xml).toContain('<lastBuildDate>Sun, 20 Sep 2026 00:00:00 GMT</lastBuildDate>');
  });

  it('respecte la limite', () => {
    expect(buildRssFeed(articles, { ...opts, limit: 1 })).not.toContain('/fr/blog/ancien/');
  });
});
