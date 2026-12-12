import {
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PartnerApiError, toPartnerApiError } from './partner-api-error';
import {
  API_KEY_PATTERN,
  apiKeyMode,
  generateApiKey,
  hashApiKey,
  ipMatches,
  isValidIpRule,
  readApiKey,
  requestFingerprint,
  signWebhook,
  verifyWebhookSignature,
} from './partner-api-key';
import { PartnerApiRateLimiter, RATE_LIMITS } from './partner-api-rate-limit';
import {
  apiPlan,
  decodeCursor,
  encodeCursor,
  esimPlanView,
  flagUrlOf,
  lpaOf,
  parseDateEnd,
} from './partner-api.mappers';
import { apiOrderStatus } from './partner-api.types';
import { isPrivateAddress } from './partner-webhooks.service';

describe('partner API keys', () => {
  it('should make keys that carry their mode and hash the same every time', () => {
    const live = generateApiKey('live');
    const test = generateApiKey('test');
    expect(live.key).toMatch(API_KEY_PATTERN);
    expect(apiKeyMode(live.key)).toBe('live');
    expect(apiKeyMode(test.key)).toBe('test');
    expect(live.hash).toBe(hashApiKey(live.key));
    expect(live.hash).toHaveLength(64);
    expect(live.key.startsWith(live.prefix)).toBe(true);
    expect(live.key.endsWith(live.lastFour)).toBe(true);
    expect(generateApiKey('live').key).not.toBe(live.key);
  });

  it('should refuse anything that is not a key', () => {
    expect(apiKeyMode('esk_live_short')).toBeNull();
    expect(apiKeyMode('sk_live_' + 'a'.repeat(40))).toBeNull();
  });

  it('should read the key from Authorization or X-API-Key', () => {
    expect(readApiKey({ authorization: 'Bearer esk_test_abc' })).toBe(
      'esk_test_abc',
    );
    expect(readApiKey({ 'x-api-key': ' esk_test_abc ' })).toBe('esk_test_abc');
    expect(readApiKey({})).toBeNull();
  });
});

describe('webhook signatures', () => {
  const secret = 'whsec_test';
  const body = '{"id":"evt_1","type":"order.completed"}';

  it('should verify its own signature and nothing else', () => {
    const now = 1_800_000_000;
    const header = signWebhook(secret, body, now);
    expect(header).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(secret, body, header, 300, now)).toBe(true);
    expect(verifyWebhookSignature('whsec_other', body, header, 300, now)).toBe(
      false,
    );
    expect(verifyWebhookSignature(secret, body + ' ', header, 300, now)).toBe(
      false,
    );
  });

  it('should refuse an old delivery replayed later', () => {
    const header = signWebhook(secret, body, 1_800_000_000);
    expect(
      verifyWebhookSignature(secret, body, header, 300, 1_800_000_000 + 301),
    ).toBe(false);
  });
});

describe('IP allow-list', () => {
  it('should match single addresses and IPv4 ranges', () => {
    expect(ipMatches('203.0.113.10', '203.0.113.10')).toBe(true);
    expect(ipMatches('::ffff:203.0.113.10', '203.0.113.10')).toBe(true);
    expect(ipMatches('203.0.113.77', '203.0.113.0/24')).toBe(true);
    expect(ipMatches('203.0.114.1', '203.0.113.0/24')).toBe(false);
    expect(ipMatches('10.1.2.3', '0.0.0.0/0')).toBe(true);
  });

  it('should accept only real rules', () => {
    expect(isValidIpRule('203.0.113.0/24')).toBe(true);
    expect(isValidIpRule('2001:db8::1')).toBe(true);
    expect(isValidIpRule('300.1.1.1')).toBe(false);
    expect(isValidIpRule('example.com')).toBe(false);
  });
});

describe('webhook targets', () => {
  it('should treat internal addresses as private', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.5',
      '172.20.1.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      'fd00::1',
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('2606:4700::1111')).toBe(false);
  });
});

describe('rate limiter', () => {
  it('should stop at the limit and start again in the next minute', () => {
    const limiter = new PartnerApiRateLimiter(60_000);
    const t = 1_000_000;
    for (let i = 0; i < RATE_LIMITS.write; i++) {
      expect(limiter.hit(1, 'write', t).allowed).toBe(true);
    }
    const refused = limiter.hit(1, 'write', t + 1000);
    expect(refused.allowed).toBe(false);
    expect(refused.resetSec).toBe(59);
    // Another key is not affected.
    expect(limiter.hit(2, 'write', t).allowed).toBe(true);
    expect(limiter.hit(1, 'write', t + 60_000).allowed).toBe(true);
  });
});

describe('order status', () => {
  const base = { quantity: 2, esimCount: 0 };
  it('should be completed once every eSIM is there', () => {
    expect(apiOrderStatus({ ...base, status: 'paid', esimCount: 2 })).toBe(
      'completed',
    );
    expect(apiOrderStatus({ ...base, status: 'paid', esimCount: 1 })).toBe(
      'processing',
    );
  });
  it('should keep cancellations and refunds', () => {
    expect(apiOrderStatus({ ...base, status: 'cancelled' })).toBe('cancelled');
    expect(apiOrderStatus({ ...base, status: 'refunded', esimCount: 2 })).toBe(
      'refunded',
    );
  });
  it('should read a topup from its own status', () => {
    expect(
      apiOrderStatus({
        ...base,
        orderType: 'TOPUP',
        status: 'MANUAL_INTERVENTION',
      }),
    ).toBe('failed');
    expect(
      apiOrderStatus({ ...base, orderType: 'TOPUP', status: 'completed' }),
    ).toBe('completed');
    expect(
      apiOrderStatus({ ...base, orderType: 'TOPUP', status: 'paid' }),
    ).toBe('processing');
  });
});

describe('helpers', () => {
  it('should round-trip a cursor and refuse a made-up one', () => {
    expect(decodeCursor(encodeCursor(42))).toBe(42);
    expect(decodeCursor(undefined)).toBeNull();
    expect(() => decodeCursor('nonsense')).toThrow(PartnerApiError);
  });

  it('should build the LPA string from its parts', () => {
    expect(lpaOf('smdp.example.com', 'ABC')).toBe('LPA:1$smdp.example.com$ABC');
    expect(lpaOf(null, 'ABC')).toBeNull();
    expect(lpaOf('x', 'y', 'LPA:1$given$code')).toBe('LPA:1$given$code');
  });

  it('should read `to` as the end of that day in Vietnam', () => {
    expect(parseDateEnd('2026-11-30', 'to')).toBe('2026-11-30T17:00:00.000Z');
  });

  it('should fingerprint a body whatever its key order', () => {
    expect(requestFingerprint('POST', '/orders', { a: 1, b: [1, 2] })).toBe(
      requestFingerprint('POST', '/orders', { b: [1, 2], a: 1 }),
    );
    expect(requestFingerprint('POST', '/orders', { a: 1 })).not.toBe(
      requestFingerprint('POST', '/orders', { a: 2 }),
    );
  });
});

describe('error body', () => {
  it('should keep our own codes', () => {
    const e = toPartnerApiError(
      new PartnerApiError(402, 'insufficient_balance', 'Không đủ', {
        requiredVnd: 1,
      }),
    );
    expect(e).toEqual({
      status: 402,
      code: 'insufficient_balance',
      message: 'Không đủ',
      details: { requiredVnd: 1 },
    });
  });

  it('should turn validation errors into validation_failed with the fields', () => {
    const e = toPartnerApiError(
      new UnprocessableEntityException({
        status: 422,
        errors: { quantity: 'quantity tối thiểu là 1.' },
      }),
    );
    expect(e.code).toBe('validation_failed');
    expect(e.details).toEqual({ quantity: 'quantity tối thiểu là 1.' });
  });

  it('should pass a business refusal through and hide a crash', () => {
    expect(
      toPartnerApiError(new BadRequestException('Gói đã ngừng bán.')),
    ).toMatchObject({
      status: 400,
      code: 'bad_request',
      message: 'Gói đã ngừng bán.',
    });
    expect(toPartnerApiError(new NotFoundException('x')).code).toBe(
      'not_found',
    );
    const crash = toPartnerApiError(new Error('relation "x" does not exist'));
    expect(crash.status).toBe(500);
    expect(crash.message).not.toContain('relation');
  });
});

describe('supplier outage', () => {
  it('should keep the portal wording of a 503 and its own code', () => {
    const { ServiceUnavailableException } =
      jest.requireActual('@nestjs/common');
    const e = toPartnerApiError(
      new ServiceUnavailableException('Hệ thống đang bị gián đoạn.'),
    );
    expect(e).toMatchObject({
      status: 503,
      code: 'service_unavailable',
      message: 'Hệ thống đang bị gián đoạn.',
    });
  });
});

describe('plan and eSIM detail fields', () => {
  const plan = {
    id: 1,
    name: 'Japan - Total 5 GB - 7 days',
    slug: 'jp-5gb-7d',
    destinationName: 'Nhật Bản',
    destinationFlagUrl: 'https://cdn.airalo.com/flags/jp.png',
    destinationCountryCode: 'JP',
    region: null,
    durationDays: 7,
    dataMb: 5120,
    type: 'fixed',
    topUp: false,
    purchaseKind: 'addon' as const,
    hasCallSms: false,
    tiktokAi: false,
    tiktokAiKnown: true,
    tiktokIos: true,
    tiktokAndroid: false,
    chatGpt: true,
    activationDeadline: '2027-06-10',
    availableStock: null,
    isKyc: false,
    hotSpot: true,
    hotSpotAllow: '10GB/ngày',
    throttleSpeed: null,
    sms: null,
    call: null,
    refundable: true,
    isAbleMultidate: false,
    suggestedRetailVnd: 100000,
    unitPriceUsd: 2,
    suggestedRetailUsd: 4,
    apn: null,
    speed: '4G',
    operatorName: 'KDDI',
    dailyResetPolicy: null,
    dailyResetUtcOffset: null,
    listPriceVnd: 120000,
    unitPriceVnd: 60000,
    purchasable: true,
  };

  it('should give the product page facts a partner needs', () => {
    const out = apiPlan(plan, 'https://esim.vn/');
    expect(out.destination).toEqual({
      name: 'Nhật Bản',
      countryCode: 'JP',
      flagUrl: 'https://esim.vn/flags/JP.svg',
    });
    expect(out.appSupport).toEqual({
      tiktokIos: true,
      tiktokAndroid: false,
      chatGpt: true,
    });
    expect(out.topupKind).toBe('addon');
    expect(out.hotspotAllowance).toBe('10GB/ngày');
    expect(out.activationDeadline).toBe('2027-06-10');
    expect(out.stockAvailable).toBeNull();
  });

  it('should say "unknown" for TikTok and AI when nobody knows', () => {
    const out = apiPlan({ ...plan, tiktokAiKnown: false });
    expect(out.tiktokAndAi).toBeNull();
    expect(out.appSupport).toEqual({
      tiktokIos: null,
      tiktokAndroid: null,
      chatGpt: null,
    });
  });

  it('should never hand out a supplier CDN flag', () => {
    expect(flagUrlOf('https://cdn.airalo.com/x.png', null, 'https://a')).toBe(
      null,
    );
    expect(flagUrlOf('/flags/VN.svg', null, 'https://a')).toBe(
      'https://a/flags/VN.svg',
    );
    expect(flagUrlOf(null, 'th', 'https://a')).toBe('https://a/flags/TH.svg');
  });

  it('should send no cost, supplier or APN with a plan', () => {
    const text = JSON.stringify(apiPlan(plan));
    expect(text).not.toMatch(/cost|provider|supplier|ipExport|markup/i);
  });

  it("should describe an eSIM's plan without its supplier", () => {
    const view = esimPlanView({
      planId: 9,
      planCode: 'tr-1d',
      planName: 'Turkey 1 day',
      standardName: 'Turkey - Daily 500 MB/day - 1 day',
      provider: 'esimaccess',
      planType: 'daily',
      durationDays: 1,
      periodNum: 3,
      destinationName: 'Thổ Nhĩ Kỳ',
      destinationCountryCode: 'TR',
      isRegion: false,
      topUp: true,
      supplierActiveType: 2,
    });
    expect(view.durationDays).toBe(3);
    expect(view.destination).toEqual({ name: 'Thổ Nhĩ Kỳ', countryCode: 'TR' });
    expect(view.topupKind).toBe('topup');
    expect(view.validityStart).toBe('first_connection');
    expect(JSON.stringify(view)).not.toMatch(/esimaccess|provider/);
  });
});
