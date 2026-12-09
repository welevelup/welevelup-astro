import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Resend } from 'resend';
import { Redis } from '@upstash/redis';

// Daily job: stops the Mollie subscription of a donor whose monthly charge
// failed 14+ days ago and who has not paid since, so "nothing more will be
// taken" is true. Ships DISABLED and safe:
//   - Nothing is cancelled unless SUSPEND_UNPAID_ENABLED is "true". Until then
//     every run is a dry run that only reports counts.
//   - `?dryRun=1` forces a dry run even when enabled.
//   - The "paused" email is sent only when EMAILS_APPROVED is "true" (wording
//     awaiting sign-off); otherwise the subscription is stopped silently.
//   - A Redis claim per subscription makes a re-run harmless.
// Responses carry counts only: no emails, names or customer ids.
// Helpers are inlined on purpose (Vercel bundles each function on its own), so
// the email below mirrors sendSubscriptionSuspended in src/lib/email.ts.
export const config = { maxDuration: 60 };

const FROM = 'Level Up <no-reply@welevelup.org>';
const SITE_URL = 'https://welevelup.org';
/** Where "start again" sends a donor. Same page the failed-payment emails use. */
const RESTART_URL = `${SITE_URL}/donate`;
const LOOKBACK_DAYS = 45;
const MAX_PAGES = 8;
const MAX_SUSPENSIONS_PER_RUN = 25;
const CLAIM_TTL_SECONDS = 120 * 86400;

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

// ── helpers ──────────────────────────────────────────────────────────────

function isAuthorised(req: VercelRequest): boolean {
  const secret = process.env.CRON_SECRET;
  const header = req.headers.authorization || '';
  if (!secret || !header.startsWith('Bearer ')) return false;
  const digest = (value: string) => createHmac('sha256', 'suspend').update(value).digest();
  return timingSafeEqual(digest(header.slice(7)), digest(secret));
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');

async function mollie(method: 'GET' | 'DELETE', path: string, apiKey: string): Promise<any> {
  const res = await fetch(path.startsWith('http') ? path : `https://api.mollie.com/v2${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new Error(`Mollie ${res.status} on ${method} ${path.split('?')[0].replace(/\/(cst|sub)_[A-Za-z0-9]+/g, '/:id')}`);
  return method === 'GET' ? res.json() : null;
}

function emailHtml(name: string, amount: string): string {
  const first = escapeHtml(name ? name.split(' ')[0] : '');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Level Up</title></head>
<body style="margin:0;padding:24px;background:#f4f4f4;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;color:#0c0a3e;">
<div style="max-width:560px;margin:0 auto;background:#ffffff;padding:32px;border-radius:6px;font-size:15px;line-height:1.6;">
<p style="margin:0 0 20px;">${first ? `Hi ${first},` : 'Hi,'}</p>
<p style="margin:0 0 20px;">Your monthly donation of <strong>£${escapeHtml(amount)}</strong> couldn't be taken, and we haven't been able to sort it out, so we've stopped it for now. Nothing more will be taken unless you choose to restart.</p>
<p style="margin:0 0 20px;">If you'd like to start again:</p>
<p style="margin:24px 0;"><a href="${RESTART_URL}" style="display:inline-block;padding:12px 28px;background:#4930d9;color:#fffdf0;text-decoration:none;font-weight:700;border-radius:4px;">Restart my donation</a></p>
<p style="margin:0 0 20px;">If you have questions, reply to this email or write to <a href="mailto:hello@welevelup.org" style="color:#4930d9;">hello@welevelup.org</a>. Thank you for your support so far.</p>
<p style="margin:24px 0 4px;">In solidarity,</p><p style="margin:0 0 20px;">Level Up</p>
<p style="margin:0;font-size:12px;color:#666;">You're receiving this because of your monthly donation to Level Up.</p>
</div></body></html>`;
}

// ── handler ──────────────────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!isAuthorised(req)) return res.status(401).json({ error: 'Unauthorized' });

  const apiKey = process.env.MOLLIE_API_KEY;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!apiKey || !redisUrl || !redisToken) return res.status(500).json({ error: 'Not configured' });

  const enabled = process.env.SUSPEND_UNPAID_ENABLED === 'true';
  const emailsApproved = process.env.EMAILS_APPROVED === 'true';
  const url = new URL(req.url || '', 'http://localhost');
  const forcedDryRun = !enabled || url.searchParams.get('dryRun') === '1';
  const redis = new Redis({ url: redisUrl, token: redisToken });
  const now = new Date();
  const windowStart = new Date(now.getTime() - LOOKBACK_DAYS * DAY_MS).toISOString();

  try {
    const payments: any[] = [];
    let next = '/payments?limit=250';
    let reachedWindowStart = false;
    for (let page = 0; page < MAX_PAGES && next; page++) {
      const data = await mollie('GET', next, apiKey);
      const batch: any[] = data._embedded?.payments || [];
      payments.push(...batch);
      next = data._links?.next?.href || '';
      if (!batch.length || isBefore(batch[batch.length - 1].createdAt, windowStart) || !next) { reachedWindowStart = true; break; }
    }
    // Page cap hit before the whole window was read: payments that would protect
    // a donor may be missing, so never cancel anything on an incomplete picture.
    const truncated = !reachedWindowStart;
    const dryRun = forcedDryRun || truncated;
    if (truncated) console.warn('[suspend-unpaid] page limit reached before the window start; running as dry run');
    const recent = payments.filter((p) => !isBefore(p.createdAt, windowStart) && p.customerId);

    const failures: FailedRecurring[] = recent
      .filter((p) => p.status === 'failed' && p.sequenceType === 'recurring')
      .map((p) => ({
        paymentId: p.id, customerId: p.customerId, subscriptionId: p.subscriptionId || '', sequenceType: 'recurring', failedAt: p.createdAt,
      }));
    const paid: PaidRecord[] = recent
      .filter((p) => p.status === 'paid' && p.paidAt)
      .map((p) => ({ customerId: p.customerId, subscriptionId: p.subscriptionId || '', sequenceType: p.sequenceType || 'oneoff', paidAt: p.paidAt }));

    const claimed = new Set<string>();
    for (const subscriptionId of new Set(failures.map((f) => f.subscriptionId).filter(Boolean))) {
      if (await redis.get(`suspend-unpaid:${subscriptionId}`)) claimed.add(subscriptionId);
    }

    // First pass is cheap and offline; subscription status is read only for the few that pass it.
    const candidates = selectSuspensions({
      failures, paid, subscriptionStatus: () => 'active', alreadyClaimed: (id) => claimed.has(id), now,
    });
    const statuses = new Map<string, string | null>();
    for (const c of candidates) {
      try {
        const sub = await mollie('GET', `/customers/${c.customerId}/subscriptions/${c.subscriptionId}`, apiKey);
        statuses.set(c.subscriptionId, sub.status);
      } catch {
        statuses.set(c.subscriptionId, null);
      }
    }
    const due = selectSuspensions({
      failures, paid, subscriptionStatus: (_c, id) => statuses.get(id) ?? null, alreadyClaimed: (id) => claimed.has(id), now,
    });

    let suspended = 0, emailed = 0, errors = 0;
    if (!dryRun) {
      const resend = emailsApproved ? new Resend(process.env.RESEND_API_KEY || '') : null;
      for (const s of due.slice(0, MAX_SUSPENSIONS_PER_RUN)) {
        const claimKey = `suspend-unpaid:${s.subscriptionId}`;
        try {
          const ok = await redis.set(claimKey, '1', { nx: true, ex: CLAIM_TTL_SECONDS });
          if (!ok) continue; // another run got there first
          try {
            await mollie('DELETE', `/customers/${s.customerId}/subscriptions/${s.subscriptionId}`, apiKey);
          } catch (err) {
            await redis.del(claimKey).catch(() => {});
            throw err;
          }
          suspended++;
          if (!resend) continue;
          const sub = await mollie('GET', `/customers/${s.customerId}/subscriptions/${s.subscriptionId}`, apiKey);
          const customer = await mollie('GET', `/customers/${s.customerId}`, apiKey);
          if (!customer.email) continue;
          const { error } = await resend.emails.send({
            from: FROM,
            to: customer.email,
            subject: 'Your Level Up donation has been paused',
            html: emailHtml(customer.name || '', sub.amount?.value || ''),
          });
          if (error) { errors++; continue; }
          emailed++;
        } catch (err) {
          errors++;
          console.error('[suspend-unpaid] failed for one subscription:', err instanceof Error ? err.message : String(err));
        }
      }
    }

    return res.status(200).json({
      enabled,
      dryRun,
      truncated,
      emailsApproved,
      failedChargesInWindow: failures.length,
      dueNow: due.length,
      suspended,
      emailed,
      errors,
    });
  } catch (err) {
    console.error('[suspend-unpaid] run failed:', err instanceof Error ? err.message : String(err));
    return res.status(500).json({ error: 'Run failed' });
  }
}
