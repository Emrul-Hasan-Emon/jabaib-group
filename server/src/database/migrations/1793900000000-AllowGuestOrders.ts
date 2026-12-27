import { MigrationInterface, QueryRunner } from 'typeorm';

/** Guest checkout: an order may be placed without a customer account. */
export class AllowGuestOrders1793900000000 implements MigrationInterface {
  name = 'AllowGuestOrders1793900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "order" ALTER COLUMN "userId" DROP NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Guest orders cannot satisfy NOT NULL; they must be removed or assigned
    // to an account before rolling back.
    await queryRunner.query(
      `ALTER TABLE "order" ALTER COLUMN "userId" SET NOT NULL`,
    );
  }
}
