import { Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DatabaseService } from '../../../database/database.service';
import { HomepageSection } from '../../../database/entities/homepage-section.entity';
import { productToSummary } from '../../../catalog/product/utils/product-summary';
import {
  bannerItem,
  isBannerLive,
} from '../../banner/services/user-banner.service';

/**
 * Storefront homepage sections. Each section's admin-configured `content`
 * can PIN ids (productIds / categoryIds / bannerIds) or use a SMART mode
 * ({ sort, limit }) where we resolve the latest/featured records live. The
 * landing page therefore always renders from the DB as merchandised.
 */
@Injectable()
export class UserHomepageSectionService {
  constructor(private readonly database: DatabaseService) {}

  async list() {
    const sections = await this.database.homepageSection.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', id: 'ASC' },
    });
    return Promise.all(sections.map((s) => this.resolve(s)));
  }

  private async resolve(section: HomepageSection) {
    const content = (section.content ?? {}) as HomepageContent;
    // Storefront-safe shape: no admin audit fields (creator/updater names).
    const base = {
      id: section.id,
      key: section.key,
      title: section.title,
      titleBN: section.titleBN,
      type: section.type,
      content: section.content ?? {},
      sortOrder: section.sortOrder,
    };
    switch (section.type) {
      case 'products':
        return { ...base, items: await this.resolveProducts(content) };
      case 'categories':
        return { ...base, items: await this.resolveCategories(content) };
      case 'banners':
        return { ...base, items: await this.resolveBanners(content) };
      default:
        // custom sections pass their content through untouched.
        return { ...base, items: [] };
    }
  }

  private async resolveProducts(content: HomepageContent) {
    const pinned = toIdArray(content.productIds);
    const limit = toLimit(content.limit, 8);
    const sort = orderFromSort(
      typeof content.sort === 'string' ? content.sort : 'newest',
    );

    if (pinned.length) {
      const products = await this.database.product.find({
        where: { id: In(pinned), isPublished: true, isActive: true },
        relations: {
          category: true,
          collection: true,
          media: true,
          skus: true,
        },
      });
      const byId = new Map(products.map((p) => [p.id, p]));
      return pinned
        .map((id) => byId.get(id))
        .filter((p): p is NonNullable<typeof p> => !!p)
        .slice(0, limit)
        .map(productToSummary);
    }

    const where: Record<string, unknown> = {
      isPublished: true,
      isActive: true,
    };
    const [data, count] = await this.database.product.findAndCount({
      where,
      relations: { category: true, collection: true, media: true, skus: true },
      order: sort,
      take: limit,
    });
    void count;
    return data.map(productToSummary);
  }

  private async resolveCategories(content: HomepageContent) {
    const pinned = toIdArray(content.categoryIds);
    const limit = toLimit(content.limit, 8);

    if (pinned.length) {
      const categories = await this.database.category.find({
        where: { id: In(pinned), isActive: true },
        order: { sortOrder: 'ASC', id: 'ASC' },
      });
      const byId = new Map(categories.map((c) => [c.id, c]));
      return pinned
        .map((id) => byId.get(id))
        .filter((c): c is NonNullable<typeof c> => !!c)
        .slice(0, limit)
        .map(categoryItem);
    }

    const categories = await this.database.category.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', id: 'ASC' },
      take: limit,
    });
    return categories.map(categoryItem);
  }

  private async resolveBanners(content: HomepageContent) {
    const pinned = toIdArray(content.bannerIds);
    const limit = toLimit(content.limit, 3);
    const now = Date.now();

    if (pinned.length) {
      const banners = await this.database.banner.find({
        where: { id: In(pinned), isActive: true },
        order: { sortOrder: 'ASC', id: 'ASC' },
      });
      // Pinned banners obey their schedule exactly like the hero list.
      const byId = new Map(
        banners.filter((b) => isBannerLive(b, now)).map((b) => [b.id, b]),
      );
      return pinned
        .map((id) => byId.get(id))
        .filter((b): b is NonNullable<typeof b> => !!b)
        .slice(0, limit)
        .map(bannerItem);
    }

    // Filter the schedule BEFORE applying the limit, otherwise scheduled or
    // expired banners eat the slots and the section renders short or empty.
    const banners = await this.database.banner.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', id: 'DESC' },
    });
    return banners
      .filter((b) => isBannerLive(b, now))
      .slice(0, limit)
      .map(bannerItem);
  }
}

interface HomepageContent {
  productIds?: unknown;
  categoryIds?: unknown;
  bannerIds?: unknown;
  sort?: unknown;
  limit?: unknown;
}

function categoryItem(c: {
  id: number;
  name: string;
  nameBN: string | null;
  slug: string;
  imageUrl: string | null;
  parentId: number | null;
}) {
  return {
    id: c.id,
    name: c.name,
    nameBN: c.nameBN,
    slug: c.slug,
    imageUrl: c.imageUrl,
    parentId: c.parentId,
  };
}

function toIdArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === 'number' ? v : Number(v)))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function toLimit(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return Math.min(n, 50);
}

/** Map a section "sort" hint to a TypeORM order tuple. */
function orderFromSort(
  sort: string,
): Record<string, 'ASC' | 'DESC'> | undefined {
  switch (sort) {
    case 'oldest':
      return { createdAt: 'ASC' };
    case 'name-asc':
      return { name: 'ASC' };
    case 'featured':
      return { isFeatured: 'DESC', createdAt: 'DESC' };
    case 'price-asc':
    case 'price-desc':
      // Price-order on shelves keeps the newest-relevant default; the shop
      // list endpoint supports exact price sorting for full catalogs.
      return { createdAt: 'DESC' };
    default:
      return { createdAt: 'DESC' };
  }
}
