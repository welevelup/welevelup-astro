import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Redis } from '@upstash/redis';

// Daily job: tells Movement which monthly donors have a failed payment, so the
// Movement automations (entry rule: "Recurring payment status contains failed")
// send the reminder emails. It writes two custom fields on the supporter,
// matched by email: recurring_payment_status and recurring_payment_failed_on.
// When the donor pays again it writes "ok", which is the automations' exit rule.
//
// Ships DISABLED: until MOVEMENT_SYNC_ENABLED is "true" it only reports counts
// and never calls Movement. Never returns emails or names.
// Do NOT enable this together with FAILED_REMINDERS_ENABLED: both would email
// the same donor about the same failure.
// Helpers are inlined on purpose (Vercel bundles each function on its own).
export const config = { maxDuration: 60 };

const DEFAULT_MOVEMENT_URL = 'https://levelup.yourmovement.org';
const LOOKBACK_DAYS = 35;
const MAX_UPDATES_PER_RUN = 50;
const STATE_TTL_SECONDS = 120 * 86400;
const DAY_MS = 86_400_000;

export type PaymentStatus = 'failed' | 'ok';
export interface FailedCharge { paymentId: string; customerId: string; failedAt: string }
export interface StatusUpdate {
  customerId: string;
  status: PaymentStatus;
  /** YYYY-MM-DD of the failed charge. Only set when status is "failed". */
  failedOn?: string;
  /** What we remember having told Movement, so the same update is not repeated. */
  stateValue: string;
}

interface SelectInput {
  charges: FailedCharge[];
  /** True when this donor has a successful payment after the given failure time. */
  paidAfter: (customerId: string, failedAt: string) => boolean;
  /** Last value we stored for this donor, or null if we never told Movement anything. */
  lastState: (customerId: string) => string | null;
}

/** Decides what to tell Movement. Pure: no network, no clock. */
export function selectStatusUpdates({ charges, paidAfter, lastState }: SelectInput): StatusUpdate[] {
  const latestPerDonor = new Map<string, FailedCharge>();
  for (const charge of charges) {
    const current = latestPerDonor.get(charge.customerId);
    if (!current || charge.failedAt > current.failedAt) latestPerDonor.set(charge.customerId, charge);
  }

  const updates: StatusUpdate[] = [];
  for (const charge of latestPerDonor.values()) {
    const previous = lastState(charge.customerId);
    if (paidAfter(charge.customerId, charge.failedAt)) {
      // Only clear a status we set ourselves; never write "ok" to someone Movement was never told about.
      if (previous && previous !== 'ok') {
        updates.push({ customerId: charge.customerId, status: 'ok', stateValue: 'ok' });
      }
      continue;
    }
    const stateValue = `failed:${charge.paymentId}`;
    if (previous === stateValue) continue; // already told Movement about this failure
    updates.push({ customerId: charge.customerId, status: 'failed', failedOn: charge.failedAt.slice(0, 10), stateValue });
  }
  return updates;
}

/** Body for Movement's bulk upsert. Matching on email must be enabled for the account by Movement. */
export function movementPayload(records: Array<{ email: string; status: PaymentStatus; failedOn?: string }>) {
  return {
    records: records.map((r) => ({
      email: r.email,
      recurring_payment_status: r.status,
      ...(r.failedOn ? { recurring_payment_failed_on: r.failedOn } : {}),
    })),
    match_fields: ['email'],
  };
}

// ── helpers ────────────────────────────────────────────

function isAuthorised(req: VercelRequest): boolean {
  const secret = process.env.CRON_SECRET;
  const header = req.headers.authorization || '';
  if (!secret || !header.startsWith('Bearer ')) return false;
  const digest = (value: string) => createHmac('sha256', 'movement-status').update(value).digest();
  return timingSafeEqual(digest(header.slice(7)), digest(secret));
}

async function mollieGet(path: string, apiKey: string): Promise<any> {
  const res = await fetch(path.startsWith('http') ? path : `https://api.mollie.com/v2${path}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new Error(`Mollie ${res.status} on ${path.split('?')[0]}`);
  return res.json();
}

async function movementUpsert(baseUrl: string, token: string, body: unknown): Promise<void> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/targets/bulk_upsert`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Movement ${res.status} on bulk_upsert`);
}

// ── handler ────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!isAuthorised(req)) return res.status(401).json({ error: 'Unauthorized' });

  const apiKey = process.env.MOLLIE_API_KEY;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!apiKey || !redisUrl || !redisToken) return res.status(500).json({ error: 'Not configured' });

  const movementToken = process.env.MOVEMENT_API_KEY;
  const movementUrl = process.env.MOVEMENT_BASE_URL || DEFAULT_MOVEMENT_URL;
  const enabled = process.env.MOVEMENT_SYNC_ENABLED === 'true';
  if (enabled && !movementToken) return res.status(500).json({ error: 'MOVEMENT_API_KEY not configured' });
  if (enabled && process.env.FAILED_REMINDERS_ENABLED === 'true') {
    return res.status(409).json({ error: 'FAILED_REMINDERS_ENABLED is also on: donors would be emailed twice' });
  }

  const redis = new Redis({ url: redisUrl, token: redisToken });
  const windowStart = new Date(Date.now() - LOOKBACK_DAYS * DAY_MS).toISOString();

  try {
    // Recent payments, newest first, until we pass the look-back window.
    const payments: any[] = [];
    let url = '/payments?limit=250';
    for (let page = 0; page < 6 && url; page++) {
      const data = await mollieGet(url, apiKey);
      const batch: any[] = data._embedded?.payments || [];
      payments.push(...batch);
      if (!batch.length || batch[batch.length - 1].createdAt < windowStart) break;
      url = data._links?.next?.href || '';
    }
    const recent = payments.filter((p) => p.createdAt >= windowStart && p.customerId);

    const charges: FailedCharge[] = recent
      .filter((p) => p.status === 'failed' && p.sequenceType === 'recurring')
      .map((p) => ({ paymentId: p.id, customerId: p.customerId, failedAt: p.createdAt }));
    const paidTimes = new Map<string, string[]>();
    for (const p of recent) {
      if (p.status === 'paid' && p.paidAt) paidTimes.set(p.customerId, [...(paidTimes.get(p.customerId) || []), p.paidAt]);
    }

    const states = new Map<string, string | null>();
    for (const customerId of new Set(charges.map((c) => c.customerId))) {
      states.set(customerId, (await redis.get<string>(`movement-status:${customerId}`)) ?? null);
    }

    const due = selectStatusUpdates({
      charges,
      paidAfter: (customerId, failedAt) => (paidTimes.get(customerId) || []).some((t) => t > failedAt),
      lastState: (customerId) => states.get(customerId) ?? null,
    });

    let sent = 0, skippedNoActiveSubscription = 0, skippedNoEmail = 0, errors = 0;
    if (enabled && movementToken) {
      for (const update of due.slice(0, MAX_UPDATES_PER_RUN)) {
        try {
          if (update.status === 'failed') {
            // A donor who cancelled, or has no live subscription, is not chased.
            const subs = await mollieGet(`/customers/${update.customerId}/subscriptions`, apiKey);
            const hasActive = (subs._embedded?.subscriptions || []).some((s: any) => s.status === 'active' || s.status === 'pending');
            if (!hasActive) { skippedNoActiveSubscription++; continue; }
          }
          const customer = await mollieGet(`/customers/${update.customerId}`, apiKey);
          const email = typeof customer.email === 'string' ? customer.email.trim().toLowerCase() : '';
          if (!email) { skippedNoEmail++; continue; }

          await movementUpsert(movementUrl, movementToken, movementPayload([{ email, status: update.status, failedOn: update.failedOn }]));
          await redis.set(`movement-status:${update.customerId}`, update.stateValue, { ex: STATE_TTL_SECONDS });
          sent++;
        } catch (err) {
          errors++;
          console.error('[movement-status] failed for one donor:', err instanceof Error ? err.message : String(err));
        }
      }
    }

    return res.status(200).json({
      enabled,
      failedChargesInWindow: charges.length,
      dueNow: due.length,
      toMarkFailed: due.filter((u) => u.status === 'failed').length,
      toMarkOk: due.filter((u) => u.status === 'ok').length,
      sent,
      skippedNoActiveSubscription,
      skippedNoEmail,
      errors,
    });
  } catch (err) {
    console.error('[movement-status] run failed:', err instanceof Error ? err.message : String(err));
    return res.status(500).json({ error: 'Run failed' });
  }
}
