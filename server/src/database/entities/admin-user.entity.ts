import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from './base.entity';
import { AdminUserRoleEnum } from '../enums/user-type.enum';

@Entity()
export class AdminUser extends BaseEntity {
  @Column()
  name: string;

  @Column({ unique: true })
  email: string;

  @Column({ type: 'text' })
  passwordHash: string;

  /** "super_admin" | "admin" | "editor" — gate admin routes. */
  @Column({ type: 'varchar', length: 50, default: AdminUserRoleEnum.EDITOR })
  role: string;

  @Column({ default: true })
  @Index()
  isActive: boolean;

  /** Profile / avatar image served from the upload API. */
  @Column({ type: 'varchar', length: 250, nullable: true })
  imageUrl?: string | null;

  /** Storage path of the uploaded image (for cleanup / re-uploads). */
  @Column({ type: 'varchar', length: 250, nullable: true })
  imagePath?: string | null;

  /**
   * Never serialise the password hash: entities are returned straight from
   * services (and as relations, e.g. an order's customer), so stripping it
   * here keeps it out of every API response.
   */
  toJSON(): Omit<this, 'passwordHash' | 'toJSON'> {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { passwordHash, ...rest } = this;
    return rest;
  }
}
