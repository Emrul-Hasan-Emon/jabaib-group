'use client';

import { useEffect, useState } from 'react';
import { storefront, type SiteSettings } from './storefront';

// One request per page load, shared by the header and footer.
let pending: Promise<SiteSettings> | null = null;

function load(): Promise<SiteSettings> {
  pending ??= storefront.siteSettings().catch(() => {
    pending = null; // retry on the next mount
    return {};
  });
  return pending;
}

/** Store contact details and social links an admin set in System Settings. */
export function useSiteSettings(): SiteSettings {
  const [settings, setSettings] = useState<SiteSettings>({});
  useEffect(() => {
    let alive = true;
    load().then((s) => alive && setSettings(s));
    return () => {
      alive = false;
    };
  }, []);
  return settings;
}

/** `tel:` target for a phone typed any way (spaces, dashes, brackets). */
export function telHref(phone: string): string {
  return `tel:${phone.replace(/[^\d+]/g, '')}`;
}
