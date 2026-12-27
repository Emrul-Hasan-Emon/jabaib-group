import { Suspense } from 'react';
import { ShopContent } from '../shop/ShopContent';
import { ProductGridSkeleton } from '@/components/storefront/SectionHeader';

export const metadata = { title: 'Search — Jabaib' };

/**
 * Dedicated search results page. Reuses the shop browser with a `q` seed so
 * every shop filter (category, attribute, sort, pagination) keeps working on
 * search results; URL updates stay on /search.
 */
export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const { q } = await searchParams;
  const query = (q ?? '').trim();

  return (
    <div className="bg-background">
      <Suspense
        fallback={
          <div className="mx-auto max-w-6xl px-4 py-3 sm:py-8">
            <ProductGridSkeleton count={8} />
          </div>
        }
      >
        <ShopContent key={query} initialQuery={{ q: query }} basePath="/user/search" />
      </Suspense>
    </div>
  );
}