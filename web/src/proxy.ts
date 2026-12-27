import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/**
 * Splits the one Next.js app across two hosts:
 *
 * - `admin.<domain>` (e.g. admin.jabaibgroup.com, admin.localhost:3011 in dev)
 *   serves ONLY the admin panel, at root-level paths (/dashboard, /products …);
 *   its bare root opens /login.
 * - every other host (jabaibgroup.com, www, localhost) serves ONLY the
 *   storefront; admin paths there are a 404.
 *
 * The admin pages live in the `(admin)` route group, so their URLs carry no
 * `/admin` prefix and no rewrite is involved — this proxy only allows, blocks
 * or redirects.
 *
 * Hiding the panel is not the security boundary: every /v1/admin/* API call is
 * still authenticated and role-checked by the API.
 */

/**
 * Top-level URL segments that belong to the admin panel — one per folder in
 * `src/app/(admin)` and `src/app/(admin)/(panel)`. Add a new admin section's
 * folder name here, or it will 404 on the admin host.
 */
const ADMIN_SEGMENTS = new Set([
  'login',
  'admin-users',
  'attributes',
  'banners',
  'categories',
  'collections',
  'coupon-history',
  'coupons',
  'customers',
  'dashboard',
  'homepage-sections',
  'languages',
  'locations',
  'orders',
  'page-settings',
  'payment-gateways',
  'products',
  'returns',
  'reviews',
  'settings',
  'shipping-zones',
  'system-settings',
  'wishlists',
]);

function notFound() {
  return new NextResponse('Not Found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

/**
 * The public origin the browser used, e.g. https://admin.jabaibgroup.com.
 * `request.url` can't be used: it carries the address Next listens on
 * (127.0.0.1:5011 behind Nginx). Nginx forwards the real host in `Host` and
 * the scheme in `X-Forwarded-Proto`.
 */
function publicOrigin(request: NextRequest): string {
  const host =
    request.headers.get('x-forwarded-host') ??
    request.headers.get('host') ??
    request.nextUrl.host;
  const proto =
    request.headers.get('x-forwarded-proto')?.split(',')[0].trim() ??
    request.nextUrl.protocol.replace(':', '');
  return `${proto}://${host}`;
}

/** Redirect to a path on the same public host the request came in on. */
function redirectTo(
  request: NextRequest,
  pathWithQuery: string,
  status: 307 | 308 = 307,
) {
  return NextResponse.redirect(
    new URL(pathWithQuery, publicOrigin(request)),
    status,
  );
}

function isAdminHost(request: NextRequest): boolean {
  const host =
    request.headers.get('x-forwarded-host') ??
    request.headers.get('host') ??
    '';
  return host.toLowerCase().startsWith('admin.');
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const first = pathname.split('/')[1] ?? '';

  if (isAdminHost(request)) {
    // Keep the admin host out of search engines entirely.
    if (pathname === '/robots.txt') {
      return new NextResponse('User-agent: *\nDisallow: /\n', {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    if (pathname === '/sitemap.xml') return notFound();

    // The bare admin domain opens the login page. Sessions live in
    // localStorage, which the server can't see, so the login page itself
    // forwards an already signed-in admin on to /dashboard.
    if (pathname === '/') {
      return redirectTo(request, '/login');
    }

    // Old bookmarks: admin.<domain>/admin/products → admin.<domain>/products
    if (first === 'admin') {
      const target =
        pathname.replace(/^\/admin(?=\/|$)/, '') || '/login';
      return redirectTo(request, target + request.nextUrl.search, 308);
    }

    if (ADMIN_SEGMENTS.has(first)) return NextResponse.next();

    // Public files (logo, icons …) are shared by both hosts.
    if (first.includes('.')) return NextResponse.next();

    // The storefront is not served on the admin host.
    return notFound();
  }

  // Storefront host: no admin panel here, under either the old or new paths.
  if (first === 'admin' || ADMIN_SEGMENTS.has(first)) return notFound();

  return NextResponse.next();
}

export const config = {
  matcher: [
    // Everything except Next's own assets and dev-server internals.
    '/((?!_next/|__nextjs|favicon.ico).*)',
  ],
};
