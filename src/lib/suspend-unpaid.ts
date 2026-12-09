// Decides which subscriptions to stop: a monthly charge failed 14+ days ago and
// the donor has not paid since. Pure: no network, no clock of its own.
// api/suspend-unpaid-subscriptions.ts carries a verbatim copy of the block below
// (Vercel bundles each function alone); suspend-unpaid.test.ts fails if they drift.

// ---- pure-start ----
const DAY_MS = 86_400_000;
const SUSPEND_AFTER_DAYS = 14;

export interface FailedRecurring { paymentId: string; customerId: string; subscriptionId: string; sequenceType: string; failedAt: string }
export interface PaidRecord { customerId: string; subscriptionId: string; sequenceType: string; paidAt: string }
export interface Suspension { subscriptionId: string; customerId: string; paymentId: string }

export interface SuspendInput {
  failures: readonly FailedRecurring[];
  paid: readonly PaidRecord[];
  /** Mollie status of the subscription, or null when it could not be read. */
  subscriptionStatus: (customerId: string, subscriptionId: string) => string | null;
  alreadyClaimed: (subscriptionId: string) => boolean;
  now: Date;
}

export function selectSuspensions({ failures, paid, subscriptionStatus, alreadyClaimed, now }: SuspendInput): Suspension[] {
  // Abandoned checkouts and half-finished sign-ups are never a reason to stop a subscription.
  const latestPerSubscription = new Map<string, FailedRecurring>();
  for (const f of failures) {
    if (f.sequenceType !== 'recurring' || !f.subscriptionId) continue;
    const current = latestPerSubscription.get(f.subscriptionId);
    if (!current || f.failedAt > current.failedAt) latestPerSubscription.set(f.subscriptionId, f);
  }

  const result: Suspension[] = [];
  for (const f of latestPerSubscription.values()) {
    if ((now.getTime() - new Date(f.failedAt).getTime()) / DAY_MS < SUSPEND_AFTER_DAYS) continue;
    // Fixed by a later monthly payment on this subscription, or by a later card update (first payment).
    const fixed = paid.some(
      (p) =>
        p.customerId === f.customerId &&
        p.paidAt > f.failedAt &&
        ((p.sequenceType === 'recurring' && p.subscriptionId === f.subscriptionId) || p.sequenceType === 'first')
    );
    if (fixed) continue;
    if (subscriptionStatus(f.customerId, f.subscriptionId) !== 'active') continue;
    if (alreadyClaimed(f.subscriptionId)) continue;
    result.push({ subscriptionId: f.subscriptionId, customerId: f.customerId, paymentId: f.paymentId });
  }
  return result;
}
/** True when ISO time `a` is strictly earlier than `b`; compares parsed dates, not strings. */
export function isBefore(a: string, b: string): boolean {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta < tb;
}
// ---- pure-end ----
