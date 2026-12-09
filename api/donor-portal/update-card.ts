import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createMollieClient, SequenceType } from '@mollie/api-client';
import { Redis } from '@upstash/redis';
import { createHmac, timingSafeEqual } from 'crypto';

// Starts a card update from the donor portal. Creates a Mollie "first" payment
// for the donor's own customer record; when it is paid, Mollie gives us a fresh
// mandate and api/donor-portal/card-webhook.ts moves the subscription onto it.
// Hidden (404) unless CARD_UPDATE_ENABLED is "true". It does not touch the
// donation checkout or the existing webhook.

/** Smallest amount Mollie accepts for a verification charge on every method. */
const VERIFICATION_AMOUNT = '0.01';
const DEFAULT_SITE_URL = 'https://welevelup.org';
/** Card-update attempts allowed per Mollie customer per hour. */
export const RATE_LIMIT_MAX = 3;
const RATE_LIMIT_WINDOW_SECONDS = 3600;

export const isValidSubscriptionId = (id: string): boolean => /^sub_[A-Za-z0-9]+$/.test(id);

export function verifyToken<T = Record<string, unknown>>(token: string, secret: string): (T & { exp: number }) | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  try {
    const expected = createHmac('sha256', secret).update(data).digest('base64url');
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString()) as T & { exp: number };
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (process.env.CARD_UPDATE_ENABLED !== 'true') return res.status(404).json({ error: 'Not found' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const apiKey = process.env.MOLLIE_API_KEY;
  const secret = process.env.PORTAL_SECRET;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!apiKey || !secret || !redisUrl || !redisToken) {
    console.error('[update-card] missing env vars');
    return res.status(500).json({ error: 'Server misconfigured' });
  }

  const body = req.body as { token?: string; subscriptionId?: string; customerId?: string };
  const token = typeof body?.token === 'string' ? body.token : undefined;
  const subscriptionId = typeof body?.subscriptionId === 'string' ? body.subscriptionId : undefined;
  const customerId = typeof body?.customerId === 'string' ? body.customerId : undefined;
  if (!token || !subscriptionId) return res.status(400).json({ error: 'Missing token or subscriptionId' });
  if (!isValidSubscriptionId(subscriptionId)) return res.status(400).json({ error: 'Invalid subscriptionId' });

  const payload = verifyToken<{ email: string; customerIds?: string[]; mollieCustomerId?: string }>(token, secret);
  if (!payload) return res.status(401).json({ error: 'Invalid or expired link' });

  const allowed = payload.customerIds ?? (payload.mollieCustomerId ? [payload.mollieCustomerId] : []);
  const targetCustomer = customerId ?? (allowed.length === 1 ? allowed[0] : undefined);
  if (!targetCustomer || !allowed.includes(targetCustomer)) {
    return res.status(403).json({ error: 'Not authorised for this subscription' });
  }

  try {
    const redis = new Redis({ url: redisUrl, token: redisToken });
    const rateKey = `card-update-rate:${targetCustomer}`;
    // Create the key with its TTL atomically (NX), then INCR: a crash between the two
    // can never leave a counter without an expiry.
    await redis.set(rateKey, 0, { nx: true, ex: RATE_LIMIT_WINDOW_SECONDS });
    const attempts = await redis.incr(rateKey);
    if (attempts > RATE_LIMIT_MAX) return res.status(429).json({ error: 'Too many attempts, please try again later' });

    const mollie = createMollieClient({ apiKey });
    // Must be a live subscription of this customer: also stops a forged subscriptionId.
    const subscription = await mollie.customerSubscriptions.get(subscriptionId, { customerId: targetCustomer });
    if (subscription.status !== 'active') return res.status(409).json({ error: 'Subscription is not active' });

    const siteUrl = (process.env.PUBLIC_SITE_URL || DEFAULT_SITE_URL).replace(/\/$/, '');
    const payment = await mollie.payments.create({
      amount: { currency: subscription.amount.currency, value: VERIFICATION_AMOUNT },
      description: 'Level Up: update payment details',
      customerId: targetCustomer,
      // No `method`: with sequenceType 'first' Mollie's hosted checkout only offers recurring-capable methods.
      sequenceType: SequenceType.first,
      redirectUrl: `${siteUrl}/donor-portal/card-updated`,
      webhookUrl: `${siteUrl}/api/donor-portal/card-webhook`,
      metadata: { purpose: 'card-update', subscriptionId },
    });
    const checkoutUrl = payment.getCheckoutUrl();
    if (!checkoutUrl) throw new Error('Mollie returned no checkout URL');
    return res.status(200).json({ checkoutUrl });
  } catch (err) {
    console.error('[update-card] Mollie error:', err instanceof Error ? err.message : 'unknown error');
    return res.status(500).json({ error: 'Could not start the card update' });
  }
}
