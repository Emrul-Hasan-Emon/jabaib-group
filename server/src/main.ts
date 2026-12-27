import { ValidationPipe, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import * as path from 'node:path';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // The API sits behind Nginx on the same machine (and Cloudflare in front of
  // that). Trust only the loopback hop, so req.ip is the address Nginx saw —
  // which Nginx's real_ip module resolves to the visitor behind Cloudflare.
  // Without this every request has req.ip 127.0.0.1 and all visitors share
  // one rate limit. A client-sent X-Forwarded-For can't spoof req.ip: Express
  // stops at the first untrusted (non-loopback) hop from the right.
  app.set('trust proxy', 'loopback');

  // Security headers. CSP is disabled so Swagger UI's CDN assets keep working
  // while every other helmet default (X-Content-Type-Options, Referrer-Policy,
  // frame/embedding guards, ...) stays on.
  // Cross-Origin-Resource-Policy must allow other origins: the storefront and
  // admin (jabaibgroup.com, admin.…) load uploaded images from the API's own
  // origin (api.…), and helmet's default "same-origin" makes browsers block
  // every one of them.
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  const config = app.get(ConfigService);
  // CORS: comma-separated allow-list from CORS_ORIGINS, e.g. "https://jabaib.com,https://admin.jabaib.com".
  // Unset in dev => reflect any origin (same behaviour as the previous bare enableCors()).
  const corsOrigins = config
    .get<string>('CORS_ORIGINS')
    ?.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  app.enableCors({
    origin: corsOrigins && corsOrigins.length > 0 ? corsOrigins : true,
  });

  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  // Local disk uploads are served from this app; S3 uploads are served
  // directly from the bucket's own public URL (set in FileHandleService).
  if (config.get<string>('STORAGE_DRIVER') !== 's3') {
    const uploadDir = config.get<string>('LOCAL_UPLOAD_DIR') ?? './uploads';
    const uploadRoot = path.isAbsolute(uploadDir)
      ? uploadDir
      : path.resolve(process.cwd(), uploadDir);
    app.useStaticAssets(uploadRoot, { index: false, fallthrough: true });
  }

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: false,
    }),
  );

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Jabaib Clothing Brand API')
    .setDescription(
      'Single-vendor ecommerce API — admin panel and customer storefront.',
    )
    .setVersion('0.1.0')
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      'JWT-auth',
    )
    .addTag('Auth — Admin')
    .addTag('Auth — User')
    .addTag('Health')
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('api/docs', app, document);

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
