// Decides what the card-update webhook does with a payment Mollie reports.
// Pure: the caller re-fetches the payment and the subscription from Mollie
// first and passes the facts in; nothing here trusts a request body.
// api/donor-portal/card-webhook.ts carries a verbatim copy of the block below
// (Vercel bundles each function alone); card-update.test.ts fails if they drift.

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
