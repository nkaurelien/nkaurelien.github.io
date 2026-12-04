import { getLocalArticles } from '@/lib/localArticles';
import { buildRssFeed } from '@/lib/rss';
import { SITE_URL, SITE_TITLE, SITE_DESCRIPTION } from '@/lib/site';

// Flux RSS des articles du blog (datasources/articles, status: published).
// Généré au build : un nouvel article arrive avec le déploiement qui le publie.
// Les articles sont rédigés en français : un seul flux, liens vers /fr/blog/.
export const dynamic = 'force-static';

export function GET() {
  const xml = buildRssFeed(getLocalArticles(), {
    site: SITE_URL,
    locale: 'fr',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
  });
  return new Response(xml, {
    headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' },
  });
}
