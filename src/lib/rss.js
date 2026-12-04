// Construction du flux RSS 2.0 du blog (servi par src/app/rss.xml/route.js).
// Fonction pure : testée dans tests/rss.test.js.

/** Échappe le texte pour un nœud ou un attribut XML. */
export function escapeXml(value = '') {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** URL absolue d'un article (le site utilise trailingSlash: true). */
export function articleUrl(slug, { site, locale = 'fr' }) {
  return `${site}/${locale}/blog/${slug}/`;
}

/**
 * @param {Array<{slug: string, title: string, date?: string, excerpt?: string, categories?: string[], author?: string}>} articles
 * @param {{ site: string, locale?: string, title: string, description: string, feedPath?: string, limit?: number }} options
 */
export function buildRssFeed(articles, { site, locale = 'fr', title, description, feedPath = '/rss.xml', limit = 50 }) {
  const items = [...articles].sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, limit);

  const lastBuild = items[0]?.date ? new Date(items[0].date).toUTCString() : new Date(0).toUTCString();

  const itemXml = items
    .map(a => {
      const url = articleUrl(a.slug, { site, locale });
      const lines = [
        '    <item>',
        `      <title>${escapeXml(a.title)}</title>`,
        `      <link>${escapeXml(url)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(url)}</guid>`,
        a.date ? `      <pubDate>${new Date(a.date).toUTCString()}</pubDate>` : null,
        a.excerpt ? `      <description>${escapeXml(a.excerpt)}</description>` : null,
        a.author ? `      <dc:creator>${escapeXml(a.author)}</dc:creator>` : null,
        ...(a.categories || []).map(c => `      <category>${escapeXml(c)}</category>`),
        '    </item>',
      ];
      return lines.filter(Boolean).join('\n');
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>${escapeXml(title)}</title>
    <link>${escapeXml(`${site}/${locale}/blog/`)}</link>
    <description>${escapeXml(description)}</description>
    <language>${escapeXml(locale)}</language>
    <lastBuildDate>${lastBuild}</lastBuildDate>
    <atom:link href="${escapeXml(`${site}${feedPath}`)}" rel="self" type="application/rss+xml" />
${itemXml}
  </channel>
</rss>
`;
}
