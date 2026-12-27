import { Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { Address } from '../../database/entities/address.entity';
import { AddressType } from '../../database/enums/enums';
import type { JwtPayload } from '../../auth/jwt/jwt-payload';
import { CreateAddressDto, UpdateAddressDto } from '../dtos/address.dto';
import { resolveAddressLocation } from '../utils/address-location';

/**
 * Customer address book. Every query is scoped to the caller's userId so a
 * customer can never read or mutate someone else's addresses.
 */
@Injectable()
export class UserAddressService {
  constructor(private readonly database: DatabaseService) {}

  async list(userId: number) {
    return this.database.address.find({
      where: { userId },
      relations: { division: true, district: true },
      order: { isDefault: 'DESC', id: 'DESC' },
    });
  }

  /**
   * `actor` stamps who actually performed the create — defaults to the
   * address owner (the customer's own `POST /v1/user/address`). An admin
   * creating an address on a customer's behalf passes their own JwtPayload
   * so the tracker fields reflect the real actor, not the address owner.
   */
  async create(userId: number, dto: CreateAddressDto, actor?: JwtPayload) {
    const location = await resolveAddressLocation(
      this.database,
      dto.divisionId,
      dto.districtId,
    );
    const data: Partial<Address> = {
      userId,
      recipientName: dto.recipientName,
      phone: dto.phone,
      address: dto.address,
      divisionId: location.divisionId,
      districtId: location.districtId,
      zipCode: dto.zipCode,
      type: dto.type ?? AddressType.SHIPPING,
      isDefault: dto.isDefault ?? false,
      createdBy: actor?.id ?? userId,
      creatorType: actor?.type ?? 'user',
    };
    if (data.isDefault) await this.clearDefault(userId, undefined);
    const saved = await this.database.address.save(
      this.database.address.create(data),
    );
    return this.findOne(userId, saved.id);
  }

  async update(userId: number, id: number, dto: UpdateAddressDto) {
    const address = await this.requireOwned(userId, id);
    if (dto.isDefault && !address.isDefault) {
      await this.clearDefault(userId, id);
    }
    if (dto.divisionId !== undefined || dto.districtId !== undefined) {
      // A new division without a district drops the old district rather than
      // keeping one that may lie in another division.
      const districtId =
        dto.districtId !== undefined
          ? dto.districtId
          : dto.divisionId !== undefined &&
              dto.divisionId !== address.divisionId
            ? undefined
            : address.districtId;
      const location = await resolveAddressLocation(
        this.database,
        dto.divisionId ?? address.divisionId,
        districtId,
      );
      dto = {
        ...dto,
        divisionId: location.divisionId ?? (null as unknown as number),
        districtId: location.districtId ?? (null as unknown as number),
      };
    }
    Object.assign(address, dto, { updatedBy: userId, updaterType: 'user' });
    await this.database.address.save(address);
    return this.findOne(userId, id);
  }

  async remove(userId: number, id: number) {
    const address = await this.requireOwned(userId, id);
    await this.database.address.softRemove(address);
    return { deleted: true };
  }

  async setDefault(userId: number, id: number) {
    const address = await this.requireOwned(userId, id);
    await this.clearDefault(userId, id);
    address.isDefault = true;
    await this.database.address.save(address);
    return this.findOne(userId, id);
  }

  async findOne(userId: number, id: number) {
    const address = await this.database.address.findOne({
      where: { id, userId },
      relations: { division: true, district: true },
    });
    if (!address) throw new NotFoundException('Address not found');
    return address;
  }

  private async requireOwned(userId: number, id: number): Promise<Address> {
    const address = await this.database.address.findOne({
      where: { id, userId },
    });
    if (!address) throw new NotFoundException('Address not found');
    return address;
  }

  /** Un-set the default flag on the user's other addresses. */
  private async clearDefault(userId: number, exceptId?: number) {
    const others = await this.database.address.find({
      where: { userId, isDefault: true },
    });
    const targets = others.filter((a) => a.id !== exceptId);
    if (targets.length) {
      for (const t of targets) {
        t.isDefault = false;
        await this.database.address.save(t);
      }
    }
  }
}
