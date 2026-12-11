#!/usr/bin/env node
/**
 * Republie des articles du blog (datasources/articles/*.md) sur dev.to (API Forem v1),
 * avec un lien canonique vers le site : le référencement reste crédité au blog.
 *
 * Usage :
 *   node scripts/crosspost-devto.mjs                       # liste ce qui serait envoyé (aucun appel réseau)
 *   node scripts/crosspost-devto.mjs <slug> [<slug>…]      # aperçu du markdown transformé, sans envoi
 *   node scripts/crosspost-devto.mjs <slug> --send         # crée l'article sur dev.to EN BROUILLON
 *   node scripts/crosspost-devto.mjs <slug> --send --publish   # crée et publie
 *   node scripts/crosspost-devto.mjs <slug> --send --update    # met à jour un article déjà envoyé
 *   node scripts/crosspost-devto.mjs --all --send          # envoie tous les articles publiés pas encore envoyés
 *
 * Options :
 *   --site <url>        URL du site pour les liens canoniques (défaut : https://nkaurelien.kamitbrains.fr)
 *   --locale <fr|en>    segment de langue des URL du site (défaut : fr)
 *   --mermaid <mode>    image (défaut : rendu via mermaid.ink) | code (bloc de code laissé tel quel)
 *   --out <dossier>     écrit l'aperçu transformé de chaque article dans ce dossier
 *
 * Clé : DEVTO_API_KEY, lue dans l'environnement ou dans .env.local (jamais affichée).
 * Série dev.to : champ `series:` de l'en-tête (le même que pour les séries du site).
 * Après un envoi, l'en-tête de l'article reçoit `devto_id:` et `devto:` (URL), ce qui
 * évite les doublons et permet --update.
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTICLES_DIR = path.join(ROOT, 'datasources', 'articles');
const FILE_RE = /^(\d{4}-\d{2}-\d{2})-(.+)\.md$/;
const API = 'https://dev.to/api';
const DEFAULT_SITE = 'https://nkaurelien.kamitbrains.fr';

// ---------------------------------------------------------------------------
// Transformations pures (testées dans tests/crosspost-devto.test.js)
// ---------------------------------------------------------------------------

/** URL canonique d'un article du blog (le site utilise trailingSlash: true). */
export function canonicalUrl(slug, { site = DEFAULT_SITE, locale = 'fr' } = {}) {
  return `${site.replace(/\/$/, '')}/${locale}/blog/${slug}/`;
}

/**
 * Tags dev.to : 4 au maximum, en minuscules, lettres et chiffres seulement
 * (« ci-cd » → « cicd », « sécurité » → « securite »). Les doublons sont retirés.
 */
export function toDevtoTags(tags) {
  const list = Array.isArray(tags) ? tags : String(tags || '').split(',');
  const out = [];
  for (const raw of list) {
    const tag = String(raw)
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length === 4) break;
  }
  return out;
}

/** Encodage base64url d'un diagramme pour https://mermaid.ink/img/<code>. */
function mermaidInkUrl(source) {
  return `https://mermaid.ink/img/${Buffer.from(source, 'utf8').toString('base64url')}`;
}

/**
 * Transforme le markdown du blog en markdown compatible dev.to :
 * - retire le premier titre `# …` (dev.to affiche déjà le titre) ;
 * - rend absolus les liens et images relatifs (/blog/x, /img/…) ;
 * - remplace les blocs ```mermaid par une image (mermaid.ink) ou les laisse en code ;
 * - convertit les formules $$…$$ en balises {% katex %} ;
 * - ajoute une note de fin qui renvoie vers l'article original.
 * Les blocs de code sont protégés : rien n'y est réécrit.
 */
export function transformBody(markdown, { slug, site = DEFAULT_SITE, locale = 'fr', mermaid = 'image' } = {}) {
  const base = site.replace(/\/$/, '');
  let body = markdown.replace(/^\s*#\s+.+\n+/, '');

  // 1. Mettre de côté les blocs de code (mermaid traité à part).
  const fences = [];
  body = body.replace(/^```([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm, (match, info, code) => {
    let replacement = match;
    if (info.trim() === 'mermaid' && mermaid === 'image') {
      replacement = `![Diagramme](${mermaidInkUrl(code.replace(/\n$/, ''))})`;
    }
    fences.push(replacement);
    return `\uE000FENCE${fences.length - 1}\uE000`;
  });

  // 2. Mettre de côté le code en ligne, pour ne pas toucher à `/blog/…` ou `$x` dedans.
  const inlines = [];
  body = body.replace(/`[^`\n]+`/g, m => {
    inlines.push(m);
    return `\uE000INLINE${inlines.length - 1}\uE000`;
  });

  // 3. Liens internes et ressources relatives → URL absolues du site.
  body = body.replace(/\]\(\/blog\/([^)#\s]+?)\/?(#[^)\s]*)?\)/g, (_, s, hash = '') => `](${base}/${locale}/blog/${s}/${hash})`);
  body = body.replace(/\]\((\/(?!\/)[^)\s]+)\)/g, (_, p) => `](${base}${p})`);

  // 4. Formules en bloc $$…$$ → {% katex %}.
  body = body.replace(/\$\$\s*([\s\S]+?)\s*\$\$/g, (_, tex) => `{% katex %}\n${tex}\n{% endkatex %}`);

  // 5. Restaurer le code.
  body = body.replace(/\uE000INLINE(\d+)\uE000/g, (_, i) => inlines[Number(i)]);
  body = body.replace(/\uE000FENCE(\d+)\uE000/g, (_, i) => fences[Number(i)]);

  const original = canonicalUrl(slug, { site, locale });
  return `${body.trimEnd()}\n\n---\n\n*Article publié à l'origine sur [mon blog](${original}).*\n`;
}

/** Construit le payload `article` de l'API Forem. */
export function buildArticle(file, { site = DEFAULT_SITE, locale = 'fr', mermaid = 'image', publish = false } = {}) {
  const { data, content } = matter(file.raw);
  const article = {
    title: data.title,
    body_markdown: transformBody(content, { slug: file.slug, site, locale, mermaid }),
    published: publish,
    canonical_url: canonicalUrl(file.slug, { site, locale }),
    tags: toDevtoTags(data.tags).join(', '),
  };
  if (data.series) article.series = String(data.series);
  if (data.excerpt) article.description = String(data.excerpt).slice(0, 250);
  if (data.thumbnail) article.main_image = /^https?:/.test(data.thumbnail) ? data.thumbnail : `${site.replace(/\/$/, '')}${data.thumbnail}`;
  return article;
}

/**
 * Ajoute ou remplace des clés simples dans l'en-tête YAML sans reformater le reste
 * (gray-matter.stringify réécrirait guillemets, listes et commentaires).
 */
export function setFrontmatterFields(raw, fields) {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) throw new Error('en-tête YAML introuvable');
  let head = match[1];
  for (const [key, value] of Object.entries(fields)) {
    const line = `${key}: ${value}`;
    const re = new RegExp(`^${key}:.*$`, 'm');
    head = re.test(head) ? head.replace(re, line) : `${head}\n${line}`;
  }
  return `---\n${head}\n---\n${raw.slice(match[0].length)}`;
}

// ---------------------------------------------------------------------------
// Lecture des articles, clé, API
// ---------------------------------------------------------------------------

function loadArticles() {
  return readdirSync(ARTICLES_DIR)
    .map(name => ({ name, m: name.match(FILE_RE) }))
    .filter(({ m }) => m)
    .map(({ name, m }) => {
      const file = path.join(ARTICLES_DIR, name);
      const raw = readFileSync(file, 'utf8');
      const { data } = matter(raw);
      return { file, name, slug: m[2], raw, data, status: String(data.status || 'published').toLowerCase() };
    });
}

function readApiKey() {
  if (process.env.DEVTO_API_KEY) return process.env.DEVTO_API_KEY;
  try {
    const line = readFileSync(path.join(ROOT, '.env.local'), 'utf8')
      .split('\n')
      .find(l => l.startsWith('DEVTO_API_KEY='));
    return line ? line.slice('DEVTO_API_KEY='.length).replace(/^"|"$/g, '').trim() : '';
  } catch {
    return '';
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function devto(method, endpoint, apiKey, body) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(`${API}${endpoint}`, {
      method,
      headers: {
        'api-key': apiKey,
        accept: 'application/vnd.forem.api-v1+json',
        'content-type': 'application/json',
        'user-agent': 'blog-crosspost-script',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 && attempt < 4) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 30_000 * attempt;
      console.log(`   limite de débit dev.to, nouvel essai dans ${Math.round(wait / 1000)} s`);
      await sleep(wait);
      continue;
    }
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 300) };
    }
    if (!res.ok) {
      const detail = json.error || json.raw || JSON.stringify(json).slice(0, 300);
      throw new Error(`dev.to ${method} ${endpoint} → HTTP ${res.status} : ${detail}`);
    }
    return json;
  }
  throw new Error('dev.to : limite de débit, abandon après 4 essais');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { slugs: [], send: false, publish: false, update: false, all: false, site: DEFAULT_SITE, locale: 'fr', mermaid: 'image', out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--send') opts.send = true;
    else if (a === '--publish') opts.publish = true;
    else if (a === '--update') opts.update = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--site') opts.site = argv[++i];
    else if (a === '--locale') opts.locale = argv[++i];
    else if (a === '--mermaid') opts.mermaid = argv[++i];
    else if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a.startsWith('--')) throw new Error(`option inconnue : ${a}`);
    else opts.slugs.push(a.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/, ''));
  }
  if (!['image', 'code'].includes(opts.mermaid)) throw new Error('--mermaid attend image ou code');
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const articles = loadArticles();
  const published = articles.filter(a => a.status === 'published');

  // Sans slug ni --all : simple inventaire, aucun appel réseau.
  if (!opts.slugs.length && !opts.all) {
    console.log(`Articles publiés : ${published.length}\n`);
    for (const a of published) {
      const state = a.data.devto ? `déjà sur dev.to (${a.data.devto})` : 'pas encore envoyé';
      console.log(`- ${a.slug} — ${state}`);
    }
    console.log('\nAperçu : node scripts/crosspost-devto.mjs <slug>   |   envoi en brouillon : ajouter --send');
    return;
  }

  let targets;
  if (opts.all) {
    targets = published.filter(a => opts.update || !a.data.devto);
  } else {
    targets = opts.slugs.map((/** @type {string} */ slug) => {
      const found = articles.find(a => a.slug === slug || a.data.id === slug);
      if (!found) throw new Error(`article introuvable : ${slug}`);
      if (found.status !== 'published') throw new Error(`${slug} n'est pas publié sur le site (status: ${String(found.status)}) : envoi refusé`);
      return found;
    });
  }

  const apiKey = opts.send ? readApiKey() : '';
  if (opts.send && !apiKey) throw new Error('DEVTO_API_KEY absente (environnement ou .env.local)');

  for (const [index, a] of targets.entries()) {
    const article = buildArticle(a, { ...opts });
    const mermaidCount = (a.raw.match(/^```mermaid/gm) || []).length;
    console.log(`\n▶ ${a.slug}`);
    console.log(`   titre     : ${article.title}`);
    console.log(`   canonique : ${article.canonical_url}`);
    console.log(`   tags      : ${article.tags || '(aucun)'}`);
    if (article.series) console.log(`   série     : ${article.series}`);
    console.log(`   mermaid   : ${mermaidCount} bloc(s) → ${opts.mermaid}`);

    if (opts.out) {
      mkdirSync(opts.out, { recursive: true });
      writeFileSync(path.join(opts.out, `${a.slug}.devto.md`), article.body_markdown);
      console.log(`   aperçu    : ${path.join(opts.out, `${a.slug}.devto.md`)}`);
    }

    if (!opts.send) {
      if (!opts.out) console.log(`\n${article.body_markdown.slice(0, 1200)}${article.body_markdown.length > 1200 ? '\n[…]' : ''}`);
      continue;
    }

    if (a.data.devto_id && !opts.update) {
      console.log(`   ignoré    : déjà envoyé (devto_id ${a.data.devto_id}), ajouter --update pour le mettre à jour`);
      continue;
    }

    const res = a.data.devto_id
      ? await devto('PUT', `/articles/${a.data.devto_id}`, apiKey, { article })
      : await devto('POST', '/articles', apiKey, { article });

    const id = res.id ?? a.data.devto_id;
    const url = res.url || (res.path ? `https://dev.to${res.path}` : '');
    if (!id) throw new Error(`réponse dev.to sans identifiant pour ${a.slug}`);
    writeFileSync(a.file, setFrontmatterFields(a.raw, { devto_id: id, ...(url ? { devto: url } : {}) }));
    console.log(`   envoyé    : ${opts.publish ? 'publié' : 'brouillon'} — ${url || `id ${id}`}`);

    // Rester sous les limites de débit de dev.to entre deux écritures.
    if (index < targets.length - 1) await sleep(5_000);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(`Erreur : ${err.message}`);
    process.exit(1);
  });
}
