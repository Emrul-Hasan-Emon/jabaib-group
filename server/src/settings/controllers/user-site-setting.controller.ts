import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { In } from 'typeorm';
import { Public } from '../../auth/decorators/public.decorator';
import { DatabaseService } from '../../database/database.service';

/**
 * The System Settings keys the storefront may read. Settings are a free-form
 * admin store, so only this allow-list is ever public.
 */
export const PUBLIC_SETTING_KEYS = [
  'site_name',
  'site_name_bn',
  'support_phone',
  'support_email',
  'shop_address',
  'facebook_url',
  'instagram_url',
  'youtube_url',
] as const;

@ApiTags('Site settings (storefront)')
@Public()
@Controller({ path: 'user/site-settings', version: '1' })
export class UserSiteSettingController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  @ApiOperation({
    summary:
      'Public store details (name, support contact, social links) as a key → value map; unset keys are omitted',
  })
  async get(): Promise<Record<string, string>> {
    const rows = await this.database.systemSetting.find({
      where: { key: In([...PUBLIC_SETTING_KEYS]) },
    });
    const out: Record<string, string> = {};
    for (const row of rows) {
      const value = row.value?.trim();
      if (value) out[row.key] = value;
    }
    return out;
  }
}
