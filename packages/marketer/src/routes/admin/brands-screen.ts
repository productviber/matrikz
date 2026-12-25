/**
 * GET /admin/brands: the page for editing brands and their emails.
 *
 * The page itself is public and holds no data. It asks for the admin key and
 * then uses /api/admin/brands, which checks the key on every request.
 */

import page from '../../screens/brands/page.html?raw';
import script from '../../screens/brands/app.js?raw';
import style from '../../screens/brands/style.css?raw';

export function handleBrandsScreen(): Response {
  const nonce = crypto.randomUUID();
  // Functions, because "$" has a meaning in replacement strings.
  const html = page
    .replace('/* style */', () => style)
    .replace('/* script */', () => script)
    .replace('<script>', () => `<script nonce="${nonce}">`);

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // Emails are shown on this page next to the admin key, so nothing inside
      // one may run. Previews inherit this policy. Emails need inline styles.
      'Content-Security-Policy': [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        "style-src 'unsafe-inline'",
        'img-src https: data:',
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
    },
  });
}
