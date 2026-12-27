import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../../database/database.service';

interface ScheduledBanner {
  startsAt?: Date | string | null;
  endsAt?: Date | string | null;
}

/** True when a banner's optional [startsAt, endsAt] window contains `now`. */
export function isBannerLive(
  banner: ScheduledBanner,
  now: number = Date.now(),
): boolean {
  if (banner.startsAt && new Date(banner.startsAt).getTime() > now)
    return false;
  if (banner.endsAt && new Date(banner.endsAt).getTime() < now) return false;
  return true;
}

/** Storefront-safe banner shape (no image paths or admin audit fields). */
export function bannerItem(b: {
  id: number;
  title: string;
  titleBN: string | null;
  imageUrl: string;
  mobileImageUrl: string | null;
  linkUrl: string | null;
  position: string | null;
}) {
  return {
    id: b.id,
    title: b.title,
    titleBN: b.titleBN,
    imageUrl: b.imageUrl,
    mobileImageUrl: b.mobileImageUrl,
    linkUrl: b.linkUrl,
    position: b.position,
  };
}

/** Storefront banners: active, currently inside their (optional) date window. */
@Injectable()
export class UserBannerService {
  constructor(private readonly database: DatabaseService) {}

  async list(position?: string) {
    const where: Record<string, unknown> = { isActive: true };
    if (position) where.position = position;
    const banners = await this.database.banner.find({
      where,
      order: { sortOrder: 'ASC', id: 'DESC' },
    });
    const now = Date.now();
    return banners.filter((b) => isBannerLive(b, now)).map(bannerItem);
  }
}
