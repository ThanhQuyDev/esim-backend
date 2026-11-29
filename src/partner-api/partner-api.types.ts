import type { PartnerApiMode } from './partner-api-key';

/** Who is calling, set by `PartnerApiKeyGuard` on every partner API request. */
export type PartnerApiCaller = {
  partnerId: number;
  userId: number;
  keyId: number;
  mode: PartnerApiMode;
  partnerName: string;
};

export type PartnerApiRequest = {
  partnerApi?: PartnerApiCaller;
  partnerApiRequestId?: string;
  partnerApiStartedAt?: number;
};

/** Every event a partner can subscribe to. Adding one is fine; renaming is not. */
export const PARTNER_API_EVENT_TYPES = [
  'order.created',
  'order.completed',
  'order.failed',
  'order.cancelled',
  'order.refunded',
  'esim.ready',
  'esim.activated',
  'topup.completed',
  'topup.failed',
] as const;

export type PartnerApiEventType = (typeof PARTNER_API_EVENT_TYPES)[number];

/**
 * The order status a partner sees. The order table mixes the storefront's,
 * the topup flow's and the provisioning retry's own words; this is the short
 * list the documentation promises.
 */
export type PartnerApiOrderStatus =
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'refunded';

export function apiOrderStatus(input: {
  status: string | null | undefined;
  orderType?: string | null;
  quantity: number;
  esimCount: number;
  refundedVnd?: number;
  paidVnd?: number;
}): PartnerApiOrderStatus {
  const s = String(input.status ?? '').toLowerCase();
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'refunded') return 'refunded';
  if (input.orderType === 'TOPUP') {
    if (s === 'completed') return 'completed';
    if (s === 'failed' || s === 'manual_intervention') return 'failed';
    return 'processing';
  }
  if (input.quantity > 0 && input.esimCount >= input.quantity)
    return 'completed';
  // A supplier refusal stays paid and is asked again by the retry: it is
  // still on its way unless esim.vn gave up on it.
  if (s === 'failed') return 'failed';
  if (s === 'completed') return 'completed';
  return 'processing';
}
