import { JwtService } from '@nestjs/jwt';
import { OwnSiteGuard, STOREFRONT_HEADER } from './own-site.guard';

/** 13/12/2026: the price list and vouchers do not open as a plain link. */
describe('OwnSiteGuard', () => {
  const guard = new OwnSiteGuard('s3cret');
  const can = (
    path: string,
    headers: Record<string, string> = {},
    method = 'GET',
  ) => {
    const ctx = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => ({ path, headers, method }) }),
    };
    try {
      return guard.canActivate(ctx as never);
    } catch {
      return false;
    }
  };

  it('should refuse the reported links opened by hand', () => {
    for (const p of [
      '/api/v1/plans',
      '/api/v1/plans/by-region/esim-chau-au',
      '/api/v1/plans/by-destination/esim-trung-quoc',
      '/api/v1/coupons',
      '/api/v1/destinations',
      '/api/v1/regions/12',
      '/api/v1/seo-configs',
    ]) {
      expect(can(p)).toBe(false);
      expect(can(p, { origin: 'https://doi-thu.com' })).toBe(false);
      expect(can(p, { origin: 'https://esim.vn.doi-thu.com' })).toBe(false);
      expect(can(p, { origin: 'null' })).toBe(false);
    }
  });

  it('should let our pages, our server and signed-in people through', () => {
    const p = '/api/v1/plans/by-region/esim-chau-au';
    const token = new JwtService().sign({ id: 1 }, { secret: 's3cret' });
    const forged = new JwtService().sign({ id: 1 }, { secret: 'other' });
    expect(can(p, { origin: 'https://esim.vn' })).toBe(true);
    expect(can(p, { referer: 'https://www.esim.vn/esim-chau-au' })).toBe(true);
    expect(can(p, { [STOREFRONT_HEADER]: '1' })).toBe(true);
    expect(can(p, { authorization: `Bearer ${token}` })).toBe(true);
    expect(can(p, { authorization: `Bearer ${forged}` })).toBe(false);
  });

  it('should leave every other endpoint alone', () => {
    expect(can('/api/v1/blogs')).toBe(true);
    expect(can('/api/v1/partner-api/plans')).toBe(true);
    expect(can('/api/v1/webhooks/billion', {}, 'POST')).toBe(true);
    expect(can('/api/v1/coupons/validate', {}, 'POST')).toBe(true);
  });
});
