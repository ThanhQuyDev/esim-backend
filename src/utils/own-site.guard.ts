import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { isAllowedOrigin } from './cors-origins';

/**
 * The catalogue endpoints are there for our own pages, not for anybody who
 * opens the link or walks the pages of `/plans` (customer report 13/12/2026:
 * competitors read the price list and the voucher list straight from
 * api.esim.vn). A read of them has to come from:
 *
 * - a page of ours in a browser (`Origin` / `Referer` of an esim site),
 * - the storefront's own server ({@link STOREFRONT_HEADER}),
 * - or somebody signed in (admin, partner, customer).
 *
 * A determined scraper can fake the first two, so this is the second lock: the
 * first is that the answers hold nothing the pages do not print
 * (public-catalog-scrub.ts).
 */
const CATALOGUE =
  /^\/(?:api\/)?(?:v\d+\/)?(plans|coupons|destinations|regions|plan-prices|seo-configs|site-scripts)(?:\/|$)/i;

/** Sent by the storefront's server; `sitemap` also asks for `updatedAt`. */
export const STOREFRONT_HEADER = 'x-esim-web';

type Req = {
  method?: string;
  path?: string;
  headers?: Record<string, string | string[] | undefined>;
};

function header(req: Req, name: string): string {
  const v = req.headers?.[name];
  return (Array.isArray(v) ? v[0] : v) ?? '';
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

export function isCataloguePath(path: string): boolean {
  return CATALOGUE.test(path);
}

@Injectable()
export class OwnSiteGuard implements CanActivate {
  private readonly jwt = new JwtService();

  constructor(private readonly authSecret: string) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<Req>();
    if (!['GET', 'HEAD'].includes(String(req.method).toUpperCase())) {
      return true;
    }
    if (!isCataloguePath(String(req.path ?? ''))) return true;
    if (header(req, STOREFRONT_HEADER)) return true;
    const from =
      header(req, 'origin') || originOf(header(req, 'referer')) || '';
    if (from && from !== 'null' && isAllowedOrigin(from)) return true;
    if (this.signedIn(header(req, 'authorization'))) return true;
    throw new ForbiddenException('Forbidden');
  }

  private signedIn(authorization: string): boolean {
    if (!authorization.startsWith('Bearer ')) return false;
    try {
      this.jwt.verify(authorization.slice(7), { secret: this.authSecret });
      return true;
    } catch {
      return false;
    }
  }
}
