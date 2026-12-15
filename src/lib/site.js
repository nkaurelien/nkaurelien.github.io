// URL publique du site, sans slash final (liens absolus : RSS, sitemap, robots).
export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || 'https://nkaurelien.kamitbrains.fr').replace(/\/+$/, '');

export const SITE_TITLE = 'Astrid-Aurélien NKUMBE — Blog';
export const SITE_DESCRIPTION = 'Retours d’expérience d’ingénieur full-stack expérimenté, DevOps/CI et IA appliquée.';
