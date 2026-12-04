import { routing } from '@/i18n/routing';
import { getLocalArticles } from '@/lib/localArticles';
import { getProjectSlugs } from '@/lib/content';
import { SITE_URL } from '@/lib/site';

// Génère /sitemap.xml : pages publiques, projets et articles listés, dans chaque
// langue, avec les liens hreflang entre versions. Exclus : admin, chat, démos,
// articles unlisted (noindex) ou non publiés.
const STATIC_PATHS = ['', '/blog', '/projects', '/history', '/kamitbrains', '/contact'];

/** URL absolue avec slash final (trailingSlash: true dans next.config.mjs). */
const url = (locale, p) => `${SITE_URL}/${locale}${p}/`;

const languages = p => Object.fromEntries(routing.locales.map(l => [l, url(l, p)]));

export default function sitemap() {
  const entries = [];
  const add = (p, extra = {}, locales = routing.locales) => {
    for (const locale of locales) {
      entries.push({ url: url(locale, p), alternates: { languages: languages(p) }, ...extra });
    }
  };

  for (const p of STATIC_PATHS) add(p, { changeFrequency: p === '/blog' ? 'weekly' : 'monthly' });

  for (const locale of routing.locales) {
    for (const slug of getProjectSlugs(locale)) {
      entries.push({ url: url(locale, `/projects/${slug}`), changeFrequency: 'yearly' });
    }
  }

  for (const a of getLocalArticles()) {
    add(`/blog/${a.slug}`, { lastModified: a.date, changeFrequency: 'yearly' });
  }

  return entries;
}
