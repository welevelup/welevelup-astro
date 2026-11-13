// Puts every failed or expired Mollie payment into one plain type, so the team
// can see why money did not arrive. Pure: no network, no clock of its own.
// Used by api/admin-classify-failures.ts, which carries a verbatim copy of the
// block below (Vercel bundles each function alone, so it cannot import this
// file). classify-failures.test.ts fails if the two copies drift apart.
//
// The types map to the rows of docs "Causes, actions and emails":
//   monthly-charge-failed = 1, unpaid-after-reminders = 2, signup-never-completed = 3,
//   active-never-charged = 4, dead-mandate = 5, cancelled = 7, abandoned-checkout = 8.
//   paid-since, abandoned-then-paid and unknown are outcomes, not causes.

// ---- pure-start ----
const DAY_MS = 86_400_000;
const FIRST_REMINDER_DAYS = 3;
const STOP_AFTER_DAYS = 14;
const COMEBACK_DAYS = 7;

export type FailureType =
  | 'monthly-charge-failed'
  | 'unpaid-after-reminders'
  | 'signup-never-completed'
  | 'active-never-charged'
  | 'dead-mandate'
  | 'paid-since'
  | 'cancelled'
  | 'abandoned-checkout'
  | 'abandoned-then-paid'
  | 'unknown';

export type ClassifyEmailStatus = 'sent-day-3' | 'sent-day-7' | 'switched-off' | 'not-due-yet' | 'not-sent' | 'not-applicable';

export interface FailureInput { paymentId: string; customerId: string; sequenceType: string; failedAt: string }
export interface PaidFact { paidAt: string; sequenceType: string }
export interface CustomerFacts {
  /** False when Mollie could not be asked: we cannot say if the donor cancelled. */
  subscriptionsChecked: boolean;
  hasActiveSubscription: boolean;
  /** Active or pending. */
  hasLiveSubscription: boolean;
  hasCancelledSubscription: boolean;
  /** true = a valid mandate exists, false = mandates exist but none is valid, null = not looked up. */
  mandateValid: boolean | null;
  everPaid: boolean;
}
export interface ClassifyContext {
  facts: ReadonlyMap<string, CustomerFacts>;
  paid: ReadonlyMap<string, readonly PaidFact[]>;
  /** Entries look like `${paymentId}:3` or `${paymentId}:7`. */
  sentStages: ReadonlySet<string>;
  remindersEnabled: boolean;
  now: Date;
}
export interface ClassifiedRow { id: string; type: FailureType; ageDays: number; emailStatus: ClassifyEmailStatus }
export interface ClassifyResult { counts: Record<FailureType, number>; rows: ClassifiedRow[] }

const ageInDays = (failedAt: string, now: Date): number => (now.getTime() - new Date(failedAt).getTime()) / DAY_MS;

export function classifyFailure(input: FailureInput, ctx: ClassifyContext): FailureType {
  const paid = ctx.paid.get(input.customerId) ?? [];
  const facts = ctx.facts.get(input.customerId);
  const later = paid.filter((p) => p.paidAt > input.failedAt);
  const age = ageInDays(input.failedAt, ctx.now);

  if (input.sequenceType === 'recurring' || input.sequenceType === 'first') {
    // A one-off gift never mends a monthly charge or a half-finished sign-up.
    if (later.some((p) => p.sequenceType === 'recurring' || p.sequenceType === 'first')) return 'paid-since';
    if (!facts || !facts.subscriptionsChecked) return 'unknown';
    if (facts.hasCancelledSubscription && !facts.hasLiveSubscription) return 'cancelled';
    if (input.sequenceType === 'first') {
      return facts.hasActiveSubscription && !facts.everPaid ? 'active-never-charged' : 'signup-never-completed';
    }
    if (facts.mandateValid === false) return 'dead-mandate';
    return age >= STOP_AFTER_DAYS ? 'unpaid-after-reminders' : 'monthly-charge-failed';
  }

  // One-off checkout that did not finish: fine if the same person paid soon after.
  const cameBack = later.some((p) => new Date(p.paidAt).getTime() - new Date(input.failedAt).getTime() <= COMEBACK_DAYS * DAY_MS);
  return cameBack ? 'abandoned-then-paid' : 'abandoned-checkout';
}

function emailStatusOf(input: FailureInput, type: FailureType, ctx: ClassifyContext): ClassifyEmailStatus {
  if (input.sequenceType !== 'recurring' || type === 'paid-since' || type === 'cancelled') return 'not-applicable';
  if (ctx.sentStages.has(`${input.paymentId}:7`)) return 'sent-day-7';
  if (ctx.sentStages.has(`${input.paymentId}:3`)) return 'sent-day-3';
  if (!ctx.remindersEnabled) return 'switched-off';
  return ageInDays(input.failedAt, ctx.now) < FIRST_REMINDER_DAYS ? 'not-due-yet' : 'not-sent';
}

export function buildClassification(inputs: readonly FailureInput[], ctx: ClassifyContext): ClassifyResult {
  const rows: ClassifiedRow[] = inputs.map((input) => {
    const type = classifyFailure(input, ctx);
    return {
      id: input.paymentId,
      type,
      ageDays: Math.max(0, Math.floor(ageInDays(input.failedAt, ctx.now))),
      emailStatus: emailStatusOf(input, type, ctx),
    };
  });
  const counts: Record<FailureType, number> = {
    'monthly-charge-failed': 0, 'unpaid-after-reminders': 0, 'signup-never-completed': 0, 'active-never-charged': 0,
    'dead-mandate': 0, 'paid-since': 0, 'cancelled': 0, 'abandoned-checkout': 0, 'abandoned-then-paid': 0, 'unknown': 0,
  };
  for (const row of rows) counts[row.type] += 1;
  return { counts, rows };
}
// ---- pure-end ----
