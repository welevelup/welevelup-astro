import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Redis } from '@upstash/redis';

// Admin-only, READ-ONLY: sorts every failed or expired Mollie payment of the
// last 45 days into plain types (see src/lib/classify-failures.ts) and returns
// counts plus one anonymous row per payment: Mollie payment id, type, age in
// days, reminder status. No names, emails or customer ids leave this endpoint.
// It never sends an email and never changes anything in Mollie.
export const config = { maxDuration: 60 };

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

// ── helpers (inlined on purpose: Vercel bundles each function on its own) ──

function getRedis(): Redis {
  const url = process.env.UPSTASH_REDIS_REST_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || '';
  if (!url || !token) throw new Error('Redis not configured');
  return new Redis({ url, token });
}

async function verifySession(req: VercelRequest): Promise<boolean> {
  const cookies = req.headers.cookie ?? '';
  const match = cookies.match(/admin_session=([^;]+)/);
  const url = new URL(req.url || '', 'http://localhost');
  const token = match?.[1] || url.searchParams.get('token');
  if (!token) return false;
  try {
    const session = await getRedis().get(`session:${token}`);
    return !!session;
  } catch {
    return false;
  }
}

async function mollieGet(path: string, apiKey: string): Promise<any> {
  const res = await fetch(path.startsWith('http') ? path : `https://api.mollie.com/v2${path}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new Error(`Mollie ${res.status} on ${path.split('?')[0]}`);
  return res.json();
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

const WINDOW_DAYS = 45;
const MAX_PAGES = 8;
const LOOKUP_CONCURRENCY = 6;
const STAGES = [3, 7] as const;

// ── handler ──────────────────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!(await verifySession(req))) return res.status(401).json({ error: 'Unauthorized' });
  res.setHeader('Cache-Control', 'private, no-store');

  const apiKey = process.env.MOLLIE_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'Mollie is not configured' });

  const now = new Date();
  const windowStart = new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString();

  try {
    const payments: any[] = [];
    let truncated = false;
    let url = '/payments?limit=250';
    for (let page = 0; page < MAX_PAGES && url; page++) {
      const data = await mollieGet(url, apiKey);
      const batch: any[] = data._embedded?.payments || [];
      payments.push(...batch);
      if (!batch.length || batch[batch.length - 1].createdAt < windowStart) break;
      url = data._links?.next?.href || '';
      if (url && page === MAX_PAGES - 1) truncated = true;
    }
    const recent = payments.filter((p) => p.createdAt >= windowStart);
    const failed = recent.filter((p) => p.status === 'failed' || p.status === 'expired');

    const paid = new Map<string, PaidFact[]>();
    for (const p of recent) {
      if (p.status !== 'paid' || !p.paidAt || !p.customerId) continue;
      paid.set(p.customerId, [...(paid.get(p.customerId) || []), { paidAt: p.paidAt, sequenceType: p.sequenceType || 'oneoff' }]);
    }

    // Only donors with a monthly or sign-up failure need subscription and mandate lookups.
    const needFacts = Array.from(
      new Set(failed.filter((p) => p.customerId && p.sequenceType !== 'oneoff').map((p) => p.customerId as string))
    );
    let lookupErrors = 0;
    const lookups = await pool(needFacts, LOOKUP_CONCURRENCY, async (id): Promise<[string, CustomerFacts]> => {
      const facts: CustomerFacts = {
        subscriptionsChecked: true, hasActiveSubscription: false, hasLiveSubscription: false,
        hasCancelledSubscription: false, mandateValid: null, everPaid: (paid.get(id) || []).length > 0,
      };
      try {
        const subs = await mollieGet(`/customers/${id}/subscriptions`, apiKey);
        const list: any[] = subs?._embedded?.subscriptions || [];
        facts.hasActiveSubscription = list.some((s) => s.status === 'active');
        facts.hasLiveSubscription = list.some((s) => s.status === 'active' || s.status === 'pending');
        facts.hasCancelledSubscription = list.some((s) => s.status === 'canceled');
      } catch {
        lookupErrors++;
        facts.subscriptionsChecked = false;
      }
      try {
        const mandates = await mollieGet(`/customers/${id}/mandates`, apiKey);
        const list: any[] = mandates?._embedded?.mandates || [];
        // Nothing returned is "not looked up", never "dead": the 13 Nov check found no mandates for anyone.
        if (list.length) facts.mandateValid = list.some((m) => m.status === 'valid');
      } catch {
        lookupErrors++;
      }
      return [id, facts];
    });

    const sentStages = new Set<string>();
    const reminderKeys = failed.flatMap((p) => STAGES.map((stage) => `${p.id}:${stage}`));
    if (reminderKeys.length) {
      const values = await getRedis().mget(...reminderKeys.map((k) => `failed-reminder:${k}`));
      values.forEach((value, i) => { if (value) sentStages.add(reminderKeys[i]); });
    }

    const result = buildClassification(
      failed.map((p): FailureInput => ({
        paymentId: p.id, customerId: p.customerId || '', sequenceType: p.sequenceType || 'oneoff', failedAt: p.createdAt,
      })),
      {
        facts: new Map(lookups),
        paid,
        sentStages,
        remindersEnabled: process.env.FAILED_REMINDERS_ENABLED === 'true',
        now,
      },
    );

    return res.status(200).json({
      now: now.toISOString(),
      truncated,
      scanned: payments.length,
      lookupErrors,
      total: result.rows.length,
      counts: result.counts,
      rows: result.rows,
    });
  } catch (err) {
    console.error('admin-classify-failures failed:', err instanceof Error ? err.message : 'unknown error');
    return res.status(500).json({ error: 'Could not classify the failed payments. Try again in a minute.' });
  }
}
