import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createMollieClient } from '@mollie/api-client';
import { Redis } from '@upstash/redis';

// Mollie calls this when a card-update payment (api/donor-portal/update-card.ts)
// changes status. The request body is never trusted: it only names a payment
// id, and everything else is re-fetched from Mollie. On a paid first payment it
// points the donor's subscription at the new mandate (PATCH subscription with
// mandateId). Safe to call repeatedly: a Redis claim plus an "already on this
// mandate" check make repeats do nothing. Replies 200 to anything it ignores so
// Mollie stops retrying, and 500 only when the update itself failed.
// It is not gated by CARD_UPDATE_ENABLED: that flag only hides update-card and the UI,
// so a payment already in flight when the flag goes off still completes.
// Helpers are inlined on purpose (Vercel bundles each function on its own).

// ---- pure-start ----
/** A paid payment older than this is a stale replay, not a fresh card update. */
const MAX_PAID_AGE_MS = 48 * 3_600_000;

export interface CardPayment {
  status: string;
  sequenceType: string;
  customerId?: string;
  mandateId?: string;
  paidAt?: string;
  metadata?: { purpose?: string; subscriptionId?: string } | null;
}
export interface CardSubscription { status: string; mandateId?: string }
export type CardUpdateDecision =
  | { action: 'update'; subscriptionId: string; customerId: string; mandateId: string }
  | { action: 'ignore'; reason: string };

/**
 * `subscription` must be looked up under `payment.customerId`: null means that
 * customer does not own it, which is how ownership is enforced.
 */
export function decideCardUpdate(payment: CardPayment, subscription: CardSubscription | null, now: Date): CardUpdateDecision {
  if (payment.status !== 'paid') return { action: 'ignore', reason: 'not-paid' };
  if (payment.sequenceType !== 'first' || payment.metadata?.purpose !== 'card-update') {
    return { action: 'ignore', reason: 'not-a-card-update' };
  }
  const subscriptionId = payment.metadata?.subscriptionId;
  if (!subscriptionId || !payment.customerId || !payment.mandateId) return { action: 'ignore', reason: 'incomplete-payment' };
  const paidAt = payment.paidAt ? new Date(payment.paidAt).getTime() : NaN;
  if (!Number.isFinite(paidAt) || now.getTime() - paidAt > MAX_PAID_AGE_MS) return { action: 'ignore', reason: 'stale-paid' };
  if (!subscription) return { action: 'ignore', reason: 'subscription-not-owned' };
  if (subscription.status !== 'active') return { action: 'ignore', reason: 'subscription-not-active' };
  if (subscription.mandateId === payment.mandateId) return { action: 'ignore', reason: 'already-updated' };
  return { action: 'update', subscriptionId, customerId: payment.customerId, mandateId: payment.mandateId };
}
// ---- pure-end ----

const CLAIM_TTL_SECONDS = 60 * 86400;
/** Ignore reasons that mean a paid card update was dropped, worth an error log. */
const WARN_REASONS = new Set(['stale-paid', 'incomplete-payment', 'subscription-not-owned', 'subscription-not-active']);

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const apiKey = process.env.MOLLIE_API_KEY;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!apiKey || !redisUrl || !redisToken) {
    console.error('[card-webhook] missing env vars');
    return res.status(500).json({ error: 'Server misconfigured' });
  }

  // Mollie posts a form body `id=tr_...`; accept a JSON body too.
  const rawId = typeof req.body === 'string' ? new URLSearchParams(req.body).get('id') : req.body?.id;
  const paymentId = typeof rawId === 'string' && /^tr_[A-Za-z0-9]+$/.test(rawId) ? rawId : '';
  if (!paymentId) return res.status(400).json({ error: 'Missing payment id' });

  const claimKey = `card-update:${paymentId}`;
  try {
    const mollie = createMollieClient({ apiKey });
    const payment = await mollie.payments.get(paymentId);
    const facts: CardPayment = {
      status: payment.status,
      sequenceType: payment.sequenceType,
      customerId: payment.customerId,
      mandateId: payment.mandateId,
      paidAt: payment.paidAt,
      metadata: (payment.metadata as CardPayment['metadata']) ?? null,
    };

    // Ownership: the subscription must exist under the customer who paid.
    let subscription: CardSubscription | null = null;
    const subscriptionId = facts.metadata?.subscriptionId;
    if (facts.status === 'paid' && facts.customerId && subscriptionId) {
      try {
        const sub = await mollie.customerSubscriptions.get(subscriptionId, { customerId: facts.customerId });
        subscription = { status: sub.status, mandateId: sub.mandateId };
      } catch {
        subscription = null;
      }
    }

    const decision = decideCardUpdate(facts, subscription, new Date());
    if (decision.action === 'ignore') {
      if (WARN_REASONS.has(decision.reason)) {
        console.error(`[card-webhook] paid card-update ignored (${decision.reason}), subscription ${subscriptionId ?? 'unknown'}`);
      }
      return res.status(200).json({ ok: true, ignored: decision.reason });
    }

    const redis = new Redis({ url: redisUrl, token: redisToken });
    const claimed = await redis.set(claimKey, '1', { nx: true, ex: CLAIM_TTL_SECONDS });
    if (!claimed) return res.status(200).json({ ok: true, ignored: 'already-handled' });

    try {
      await mollie.customerSubscriptions.update(decision.subscriptionId, {
        customerId: decision.customerId,
        mandateId: decision.mandateId,
      });
    } catch (err) {
      await redis.del(claimKey).catch(() => {});
      console.error(`[card-webhook] mandate update failed, subscription ${decision.subscriptionId}`);
      throw err;
    }
    console.log(`[card-webhook] subscription ${decision.subscriptionId} moved to new mandate`);
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[card-webhook] failed:', err instanceof Error ? err.message : 'unknown error');
    return res.status(500).json({ error: 'Could not update the subscription' });
  }
}
