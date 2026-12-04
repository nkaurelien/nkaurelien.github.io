import { describe, expect, it } from 'vite-plus/test';
import { buildArticle, canonicalUrl, setFrontmatterFields, toDevtoTags, transformBody } from '../scripts/crosspost-devto.mjs';

const site = 'https://blog.example.com';

describe('toDevtoTags', () => {
  it('garde 4 tags alphanumériques en minuscules, sans accents ni doublons', () => {
    expect(toDevtoTags('Sécurité, ci-cd, securite, Next.js, docker, kubernetes')).toEqual(['securite', 'cicd', 'nextjs', 'docker']);
  });

  it('accepte une liste YAML et ignore les entrées vides', () => {
    expect(toDevtoTags(['jwt', '', ' OIDC '])).toEqual(['jwt', 'oidc']);
  });
});

describe('canonicalUrl', () => {
  it('suit la convention du site (locale + slash final)', () => {
    expect(canonicalUrl('mon-article', { site: `${site}/`, locale: 'fr' })).toBe('https://blog.example.com/fr/blog/mon-article/');
  });
});

describe('transformBody', () => {
  const body = [
    '# Titre en double',
    '',
    'Voir [cet article](/blog/autre-article) et [la section](/blog/autre-article#piege).',
    '',
    '![Capture](/img/blog/capture.png)',
    '',
    'Du code en ligne `curl /blog/pas-un-lien` reste intact.',
    '',
    '```bash',
    'echo "[lien](/blog/dans-le-code)" $$x$$',
    '```',
    '',
    '```mermaid',
    'flowchart LR',
    '    A --> B',
    '```',
    '',
    '$$',
    'E = mc^2',
    '$$',
  ].join('\n');

  const out = transformBody(body, { slug: 'mon-article', site, locale: 'fr' });

  it('retire le titre H1', () => {
    expect(out.startsWith('Voir')).toBe(true);
  });

  it('rend absolus les liens internes et les images', () => {
    expect(out).toContain('](https://blog.example.com/fr/blog/autre-article/)');
    expect(out).toContain('](https://blog.example.com/fr/blog/autre-article/#piege)');
    expect(out).toContain('![Capture](https://blog.example.com/img/blog/capture.png)');
  });

  it('ne touche ni au code en ligne ni aux blocs de code', () => {
    expect(out).toContain('`curl /blog/pas-un-lien`');
    expect(out).toContain('echo "[lien](/blog/dans-le-code)" $$x$$');
  });

  it('remplace Mermaid par une image mermaid.ink', () => {
    const encoded = Buffer.from('flowchart LR\n    A --> B', 'utf8').toString('base64url');
    expect(out).toContain(`![Diagramme](https://mermaid.ink/img/${encoded})`);
    expect(out).not.toContain('```mermaid');
  });

  it('laisse Mermaid en code avec --mermaid code', () => {
    expect(transformBody(body, { slug: 'x', site, mermaid: 'code' })).toContain('```mermaid');
  });

  it('convertit les formules en bloc en balise KaTeX', () => {
    expect(out).toContain('{% katex %}\nE = mc^2\n{% endkatex %}');
  });

  it("ajoute un renvoi vers l'article original", () => {
    expect(out).toContain('[mon blog](https://blog.example.com/fr/blog/mon-article/)');
  });
});

describe('buildArticle', () => {
  it('produit un brouillon avec lien canonique, tags et description', () => {
    const raw = ['---', 'title: "Mon titre"', 'tags: jwt, oidc, securite', 'excerpt: "Résumé."', '---', '', '# Mon titre', '', 'Corps.'].join('\n');
    const article = buildArticle({ slug: 'mon-article', raw }, { site });
    expect(article).toMatchObject({
      title: 'Mon titre',
      published: false,
      canonical_url: 'https://blog.example.com/fr/blog/mon-article/',
      tags: 'jwt, oidc, securite',
      description: 'Résumé.',
    });
  });
});

describe('buildArticle (série)', () => {
  it('reprend devto_series de l’en-tête', () => {
    const raw = ['---', 'title: "T"', 'devto_series: Sécurité Docker en homelab', '---', '', 'Corps.'].join('\n');
    expect(buildArticle({ slug: 's', raw }, { site }).series).toBe('Sécurité Docker en homelab');
  });

  it("n'envoie pas de série par défaut", () => {
    const raw = ['---', 'title: "T"', '---', '', 'Corps.'].join('\n');
    expect(buildArticle({ slug: 's', raw }, { site })).not.toHaveProperty('series');
  });
});

describe('setFrontmatterFields', () => {
  const raw = ['---', 'id: mon-article', 'title: "Titre : avec deux-points"', 'categories: [Sécurité, DevOps]', '---', '', 'Corps'].join('\n');

  it("ajoute les champs sans reformater l'en-tête existant", () => {
    const out = setFrontmatterFields(raw, { devto_id: 42, devto: 'https://dev.to/u/mon-article' });
    expect(out).toContain(
      'title: "Titre : avec deux-points"\ncategories: [Sécurité, DevOps]\ndevto_id: 42\ndevto: https://dev.to/u/mon-article\n---'
    );
    expect(out.endsWith('\nCorps')).toBe(true);
  });

  it('remplace un champ déjà présent', () => {
    const once = setFrontmatterFields(raw, { devto_id: 1 });
    expect(setFrontmatterFields(once, { devto_id: 2 })).toMatch(/devto_id: 2\n---/);
  });
});
