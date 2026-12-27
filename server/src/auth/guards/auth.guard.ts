import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import type { JwtPayload } from '../jwt/jwt-payload';

/**
 * Customer-facing API (`/v1/user/...`). Admin and customer ids come from two
 * different tables, so an admin token there would act as whichever customer
 * happens to share its numeric id (read their orders, cancel them, edit their
 * profile/cart). Only customer tokens count on these routes.
 */
const CUSTOMER_ROUTE = /^\/v\d+\/user\//;

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const request = context.switchToHttp().getRequest<Request>();
    const token = this.extractTokenFromHeader(request);

    // Public routes still read a token when one is sent: handlers such as the
    // cart and coupon preview need to tell a guest from a signed-in customer.
    // A missing or invalid token simply means "guest".
    const customerRoute = CUSTOMER_ROUTE.test(request.path ?? '');

    if (isPublic) {
      if (token) {
        const payload = await this.verify(token).catch(() => undefined);
        // A non-customer token on a public customer route is just a guest.
        if (payload && (!customerRoute || payload.type === 'user')) {
          this.attach(request, payload);
        }
      }
      return true;
    }

    if (!token) {
      throw new UnauthorizedException('Authentication required');
    }
    let payload: JwtPayload;
    try {
      payload = await this.verify(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
    if (customerRoute && payload.type !== 'user') {
      throw new ForbiddenException('A customer account is required');
    }
    this.attach(request, payload);
    return true;
  }

  private verify(token: string): Promise<JwtPayload> {
    return this.jwtService.verifyAsync<JwtPayload>(token, {
      secret: this.configService.get<string>('JWT_SECRET'),
    });
  }

  private attach(request: Request, payload: JwtPayload): void {
    (request as Request & { user: JwtPayload }).user = payload;
  }

  private extractTokenFromHeader(request: Request): string | undefined {
    const [type, token] = request.headers.authorization?.split(' ') ?? [];
    return type === 'Bearer' ? token : undefined;
  }
}
