import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../../database/database.service';

@Injectable()
export class UserAttributeService {
  constructor(private readonly database: DatabaseService) {}

  /** Active attributes with only their ACTIVE values, in display order. */
  async listActive() {
    const attributes = await this.database.attribute.find({
      where: { isActive: true },
      relations: { values: true },
      order: { id: 'ASC', values: { sortOrder: 'ASC', id: 'ASC' } },
    });
    return attributes.map((attribute) => ({
      ...attribute,
      values: (attribute.values ?? []).filter((value) => value.isActive),
    }));
  }
}
