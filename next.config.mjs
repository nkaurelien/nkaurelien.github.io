import createNextIntlPlugin from 'next-intl/plugin';

// Validate environment variables at build/startup (t3-env).
import './src/env.mjs';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.js');

// basePath pilote le deploiement :
//  - vide  -> domaine perso ou repo nkaurelien.github.io
//  - /nkaurelien -> GitHub Pages du repo `nkaurelien` (sous-chemin)
const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';
const umamiTargetUrl = (process.env.UMAMI_URL || process.env.UMAMI_SERVER_URL || '').replace(/\/$/, '');

// CSP en Report-Only : rien n'est bloqué, les violations s'affichent dans la console du
// navigateur. À passer en `Content-Security-Policy` une fois la console propre.
// Origines tierces : Vanta/three.js (cdnjs, jsdelivr), hCaptcha, Firebase (Auth, Firestore).
// Umami passe par le proxy /stats (même origine). img-src https: pour les vignettes Medium.
const hcaptcha = 'https://hcaptcha.com https://*.hcaptcha.com';
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://apis.google.com https://www.gstatic.com ${hcaptcha}`,
  `style-src 'self' 'unsafe-inline' ${hcaptcha}`,
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self' https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://*.firebaseapp.com ${hcaptcha}`,
  `frame-src 'self' https://*.firebaseapp.com ${hcaptcha}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const securityHeaders = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
  { key: 'Content-Security-Policy-Report-Only', value: csp },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // output: 'export',
  reactStrictMode: true,
  trailingSlash: true,
  basePath: basePath || undefined,
  images: {
    unoptimized: true,
  },
  // @huggingface/transformers charge onnxruntime-node via createRequire : le traçage ne le voit
  // pas et la fonction plante (« Cannot find module 'onnxruntime-node' »). On l'ajoute à la main,
  // binaires Linux x64 seulement (Vercel), selon le hoisting du gestionnaire de paquets.
  outputFileTracingIncludes: {
    '/api/chat': ['./node_modules', './node_modules/@huggingface/transformers/node_modules'].flatMap(dir => [
      `${dir}/onnxruntime-node/package.json`,
      `${dir}/onnxruntime-node/dist/**/*`,
      `${dir}/onnxruntime-node/bin/napi-v6/linux/x64/**/*`,
      `${dir}/onnxruntime-common/**/*`,
    ]),
  },
  experimental: {
    // Politique de `next upgrade --agent` et des rappels de mise à jour (valeur par défaut, rendue explicite).
    agentUpgrade: 'security',
    // Mantine n'est pas dans la liste optimisée par défaut de Next : imports « barrel » réécrits par composant.
    optimizePackageImports: ['@mantine/core', '@mantine/hooks'],
  },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  async rewrites() {
    if (!umamiTargetUrl) return [];
    return [
      {
        source: '/stats/:match*',
        destination: `${umamiTargetUrl}/:match*`,
      },
    ];
  },
};

export default withNextIntl(nextConfig);
