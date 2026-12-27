import { IsIn, IsNumber, IsOptional, IsString, Min } from 'class-validator';
import { OrderReturnStatus } from '../../database/enums/enums';

export class UpdateOrderReturnStatusDto {
  @IsIn(Object.values(OrderReturnStatus))
  status: string;

  @IsOptional()
  @IsString()
  note?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  refundAmount?: number;

  @IsOptional()
  @IsString()
  refundMethod?: string;
}
