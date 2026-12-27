import { BadRequestException } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';

/**
 * Validate the division/district pair of an address before it is stored on an
 * address-book entry or an order. Both are optional, but when given they must
 * exist and the district must lie inside the division; a district sent without
 * its division fills the division in.
 */
export async function resolveAddressLocation(
  database: DatabaseService,
  divisionId?: number | null,
  districtId?: number | null,
): Promise<{ divisionId?: number; districtId?: number }> {
  let division = divisionId ?? undefined;
  const district = districtId ?? undefined;

  if (district != null) {
    const row = await database.district.findOne({ where: { id: district } });
    if (!row) throw new BadRequestException('Unknown district');
    if (division != null && row.divisionId !== division) {
      throw new BadRequestException(
        'The selected district does not belong to the selected division',
      );
    }
    division = row.divisionId;
  }
  if (division != null) {
    const row = await database.division.findOne({ where: { id: division } });
    if (!row) throw new BadRequestException('Unknown division');
  }
  return { divisionId: division, districtId: district };
}
