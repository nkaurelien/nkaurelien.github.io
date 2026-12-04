import { SITE_URL } from '@/lib/site';

// Génère /robots.txt (au lieu de tomber dans la route [locale]).
export default function robots() {
  return {
    rules: {
      userAgent: '*',
      allow: '/',
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
