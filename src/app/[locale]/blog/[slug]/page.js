import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';
import AnchorLink from '@/components/blog/AnchorLink';
import MarkdownContent from '@/components/blog/MarkdownContent';
import ArticleActions from '@/components/blog/ArticleActions';
import SeriesNav from '@/components/blog/SeriesNav';
import { Container, Title, Text, Badge, Group, Anchor, Divider, Box } from '@mantine/core';
import { getLocalArticle, getLocalArticles, getSeriesArticles } from '@/lib/localArticles';

// Articles markdown locaux (datasources/articles/) — rendus sur le site,
// migrés manuellement vers Medium ensuite (front matter `medium:` une fois fait).

export function generateStaticParams() {
  return getLocalArticles({ includeUnlisted: true }).map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }) {
  const { slug } = await params;
  const article = getLocalArticle(slug);
  if (!article) return {};
  return {
    title: article.title,
    description: article.excerpt,
    ...(article.listed === false ? { robots: { index: false, follow: false } } : {}),
  };
}

function formatDate(date, locale) {
  if (!date) return '';
  try {
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'fr-FR', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      // Fuseau fixe : sans lui, le serveur (Vercel, UTC) et le navigateur (ex. Paris)
      // peuvent afficher deux jours différents -> erreur d'hydratation React #418.
      timeZone: 'UTC',
    }).format(new Date(date));
  } catch {
    return '';
  }
}

export default async function LocalArticlePage({ params }) {
  const { locale, slug } = await params;
  setRequestLocale(locale);

  const article = getLocalArticle(slug);
  if (!article) notFound();
  const seriesArticles = getSeriesArticles(article.series);
  const seriesIndex = seriesArticles.findIndex(a => a.slug === slug);
  const nextInSeries = seriesIndex >= 0 ? seriesArticles[seriesIndex + 1] : null;

  return (
    <Container size="md" py="xl" component="article" aria-labelledby="article-title" data-testid="article" data-slug={slug}>
      <AnchorLink href={`/${locale}/blog`} size="sm" data-testid="article-back">
        <span aria-hidden="true">← </span>Blog
      </AnchorLink>

      <Title order={1} mt="md" mb="xs" id="article-title" data-testid="article-title">
        {article.title}
      </Title>
      <Group gap="xs" mb="md">
        <Text component="time" dateTime={article.date} size="sm" c="dimmed" data-testid="article-date">
          {formatDate(article.date, locale)}
        </Text>
        {article.categories.map(c => (
          <Badge key={c} variant="light" size="sm">
            {c}
          </Badge>
        ))}
        {article.mediumUrl && (
          <Anchor href={article.mediumUrl} target="_blank" rel="noopener noreferrer" size="sm" data-testid="article-medium">
            Aussi sur Medium <span aria-hidden="true">↗</span>
            <span className="visually-hidden"> (nouvel onglet)</span>
          </Anchor>
        )}
      </Group>

      {/* Barre d'action et Auteur (Haut d'article) */}
      <ArticleActions
        id={article.id}
        slug={slug}
        title={article.title}
        date={article.date}
        author={article.author || 'CODEUR SENIOR'}
        locale={locale}
        showAuthor={true}
      />

      <SeriesNav series={article.series} articles={seriesArticles} currentSlug={slug} locale={locale} />

      <Divider my="lg" />

      <Box className="markdown-article" data-testid="article-content" style={{ lineHeight: 1.7 }}>
        <MarkdownContent content={article.content} />
      </Box>

      {nextInSeries && (
        <Text mt="xl" size="sm" data-testid="article-series-next">
          {locale === 'en' ? 'Next in the series: ' : 'Suite de la série : '}
          <AnchorLink href={`/${locale}/blog/${nextInSeries.slug}/`} fw={600}>
            {nextInSeries.title} <span aria-hidden="true">→</span>
          </AnchorLink>
        </Text>
      )}

      <Divider my="xl" />

      {/* Barre d'action récapitulative (Bas d'article) */}
      <ArticleActions
        id={article.id}
        slug={slug}
        title={article.title}
        date={article.date}
        author={article.author || 'CODEUR SENIOR'}
        locale={locale}
        showAuthor={false}
      />
    </Container>
  );
}
