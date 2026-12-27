import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../auth/decorators/public.decorator';
import { GuestCheckoutDto } from '../dtos/user-order.dto';
import { UserCheckoutService } from '../services/user-checkout.service';

/**
 * Checkout without an account. The cart stays in the visitor's browser and is
 * sent with each request; the only thing written is the order itself.
 */
@ApiTags('Checkout (guest)')
@Public()
@Controller({ path: 'user/guest-checkout', version: '1' })
export class GuestCheckoutController {
  constructor(private readonly service: UserCheckoutService) {}

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Guest checkout totals for a browser cart' })
  preview(@Body() dto: GuestCheckoutDto) {
    return this.service.previewGuest(dto);
  }

  @Post('order')
  // Placing orders writes rows and holds stock: keep anonymous callers slow.
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @ApiOperation({
    summary:
      'Place an order as a guest — returns the order summary (there is no account to look it up from later)',
  })
  place(@Body() dto: GuestCheckoutDto) {
    return this.service.placeGuest(dto);
  }
}
