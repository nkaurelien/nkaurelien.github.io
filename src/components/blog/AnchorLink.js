'use client';

import Link from 'next/link';
import { Anchor } from '@mantine/core';

// Anchor Mantine rendu via next/link. Doit être un composant client : depuis Next 16,
// un Server Component ne peut plus passer `component={Link}` (une fonction) à Anchor.
export default function AnchorLink(props) {
  return <Anchor component={Link} {...props} />;
}
