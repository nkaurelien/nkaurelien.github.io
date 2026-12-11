import { Paper, Text } from '@mantine/core';
import AnchorLink from '@/components/blog/AnchorLink';

// Encadré « Série » en tête d'article : position dans la série et liens vers
// les autres parties, dans l'ordre de lecture (series_part, puis date).
export default function SeriesNav({ series, articles, currentSlug, locale }) {
  if (!series || articles.length < 2) return null;
  const index = articles.findIndex(a => a.slug === currentSlug);
  const en = locale === 'en';

  return (
    <Paper
      component="nav"
      withBorder
      radius="md"
      p="md"
      my="md"
      aria-label={en ? `Series: ${series}` : `Série : ${series}`}
      data-testid="article-series">
      <Text size="xs" tt="uppercase" fw={700} c="dimmed">
        {en ? 'Series' : 'Série'}
        {index >= 0 && ` · ${en ? 'part' : 'partie'} ${index + 1} ${en ? 'of' : 'sur'} ${articles.length}`}
      </Text>
      <Text fw={700} mb="xs">
        {series}
      </Text>
      <ol style={{ margin: 0, paddingInlineStart: '1.25rem' }}>
        {articles.map(a => (
          <li key={a.slug}>
            {a.slug === currentSlug ? (
              <Text component="span" size="sm" fw={700} aria-current="page">
                {a.title}
              </Text>
            ) : (
              <AnchorLink href={`/${locale}/blog/${a.slug}/`} size="sm">
                {a.title}
              </AnchorLink>
            )}
          </li>
        ))}
      </ol>
    </Paper>
  );
}
