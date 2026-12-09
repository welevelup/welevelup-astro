import type { VercelRequest, VercelResponse } from '@vercel/node';
import { timingSafeEqual } from 'node:crypto';

// Movement webhook receiver: "Page action survey" (someone signs a petition).
// Sets the custom field signed_<campaign> = "yes" on the person who signed,
// so the Liquid in emails ({% if signed_x == 'yes' %}) also works for new signers.
//
// Movement docs: https://developers.yourmovement.org/docs/webhooks
//   - requests are NOT signed: we check a long secret token in the URL (?token=...)
//   - reply 2xx within 10 s; 5xx/429/timeouts are retried (1, 5, 30 min); other 4xx are not
//   - events may arrive twice; setting the same field to "yes" twice is harmless
// Upsert docs: https://developers.yourmovement.org/reference/post_targets_upsert
//
// Env vars (set in Vercel, never in code):
//   MOVEMENT_API_KEY        Movement API key (Bearer)
//   MOVEMENT_WEBHOOK_TOKEN  long random string, also put in the webhook URL in Movement
//   MOVEMENT_API_BASE       optional, defaults to https://levelup.yourmovement.org/api
//   MOVEMENT_TEST_PAGE_ID   optional, a closed test page id that also maps to signed_holloway (for testing only)
//
// Privacy: never log emails, names or Movement response bodies (they echo the record).

export const config = { maxDuration: 10 };

const DEFAULT_API_BASE = 'https://levelup.yourmovement.org/api';
const FIELD_VALUE = 'yes';
const TOTAL_DEADLINE_MS = 8000; // both Movement calls together, under Movement's 10 s limit
const TEST_PAGE_FIELD = 'signed_holloway';

// Movement page id (admin URL /admin/flows/<id>) → custom field slug.
// New petition? Add one line here.
export const SIGNED_FIELD_BY_PAGE_ID: Readonly<Record<number, string>> = Object.freeze({
  199: 'signed_dignity_for_dead_women', // Dignity for Dead Women (petition)
  200: 'signed_abortion_is_healthcare', // Abortion is Healthcare (petition)
  201: 'signed_pregnancy_in_prison', // Pregnancy in Prison (petition)
  202: 'signed_no_more_lyes', // No More Lyes (petition)
  203: 'signed_premier_league_whose_side_are_you_on', // Whose Side Are You On? (petition)
  204: 'signed_we_protect_us', // We Protect Us (signup)
  449: 'signed_holloway', // Islington Council: Finish Holloway women's centre (petition)
});

// Adds the optional test page (env MOVEMENT_TEST_PAGE_ID) without touching the real map.
export function fieldMapWithTestPage(
  testPageId: string | undefined,
  base: Readonly<Record<number, string>> = SIGNED_FIELD_BY_PAGE_ID,
): Readonly<Record<number, string>> {
  const id = asPositiveInt(testPageId);
  return id === null || base[id] ? base : Object.freeze({ ...base, [id]: TEST_PAGE_FIELD });
}

export interface SignedEvent {
  readonly actionId: number | null;
  readonly pageId: number;
  readonly targetId: number;
  readonly targetEmail: string | null;
  readonly field: string;
}

export type ParseResult =
  | { readonly kind: 'process'; readonly event: SignedEvent }
  | { readonly kind: 'ignore'; readonly reason: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asPositiveInt(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

// Vercel parses JSON bodies; if Movement ever sends another content-type we get a string/Buffer.
export function normaliseBody(body: unknown): unknown {
  const text = typeof body === 'string' ? body : Buffer.isBuffer(body) ? body.toString('utf8') : null;
  if (text === null) return body;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Decide whether a webhook payload means "this person signed one of our mapped pages".
export function parseSignedEvent(
  body: unknown,
  fieldByPageId: Readonly<Record<number, string>> = SIGNED_FIELD_BY_PAGE_ID,
): ParseResult {
  const payload = asRecord(body);
  if (!payload) return { kind: 'ignore', reason: 'body is not a JSON object' };

  const action = asRecord(payload.action);
  const kind = action?.kind ?? payload.event;
  if (payload.topic !== 'page_action' || kind !== 'survey') {
    return { kind: 'ignore', reason: `not a survey page action (topic=${String(payload.topic)}, kind=${String(kind)})` };
  }

  const pageId = asPositiveInt(asRecord(payload.page)?.id);
  if (pageId === null) return { kind: 'ignore', reason: 'missing page.id' };

  const field = fieldByPageId[pageId];
  if (!field) return { kind: 'ignore', reason: `page ${pageId} is not mapped to a signed_ field` };

  // target is null for unconfirmed double opt-in signers: nothing we can update yet.
  const target = asRecord(payload.target);
  const targetId = asPositiveInt(target?.id);
  if (targetId === null) return { kind: 'ignore', reason: `page ${pageId}: no identified target` };

  return {
    kind: 'process',
    event: { actionId: asPositiveInt(action?.id), pageId, targetId, targetEmail: nonEmptyString(target?.email), field },
  };
}

export type UpsertPlan =
  | { readonly kind: 'upsert'; readonly body: Readonly<Record<string, unknown>> }
  | { readonly kind: 'skip'; readonly reason: string };

function sameEmail(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

// Build the upsert body from the person's CURRENT record, so nothing but the custom
// field changes. If we can't identify the person safely, skip instead of guessing
// (a wrong match or a blank name would overwrite real data).
export function buildUpsert(targetRecord: unknown, event: Pick<SignedEvent, 'targetId' | 'targetEmail' | 'field'>): UpsertPlan {
  // GET /targets/{id} has no documented response schema: accept a bare object or one wrapped in target/data.
  const outer = asRecord(targetRecord);
  const target = asRecord(outer?.target) ?? asRecord(outer?.data) ?? outer;
  if (!target) return { kind: 'skip', reason: 'target lookup returned no object' };

  const recordId = asPositiveInt(target.id);
  if (recordId !== null && recordId !== event.targetId) {
    return { kind: 'skip', reason: 'target lookup returned a different person id' };
  }

  const email = nonEmptyString(target.email);
  if (email && event.targetEmail && !sameEmail(email, event.targetEmail)) {
    return { kind: 'skip', reason: 'target email differs from the webhook payload' };
  }

  const firstName = nonEmptyString(target.first_name);
  const lastName = nonEmptyString(target.last_name);
  if (!firstName || !lastName) {
    return { kind: 'skip', reason: 'target has no first_name/last_name; refusing to overwrite names' };
  }

  const externalId = nonEmptyString(target.external_id);
  if (externalId) {
    const record: Record<string, unknown> = { external_id: externalId, first_name: firstName, last_name: lastName, [event.field]: FIELD_VALUE };
    if (email) record.email = email;
    return { kind: 'upsert', body: { record } };
  }

  // No external_id: match on email. Movement must have email matching enabled for
  // this API key (ask support@yourmovement.org); otherwise the API rejects it.
  if (email) {
    return {
      kind: 'upsert',
      body: { record: { email, first_name: firstName, last_name: lastName, [event.field]: FIELD_VALUE }, match_fields: ['email'] },
    };
  }

  return { kind: 'skip', reason: 'target has neither external_id nor email' };
}

export function isValidToken(provided: unknown, expected: string | undefined): boolean {
  if (!expected || typeof provided !== 'string' || provided === '') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class MovementApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

// Error messages carry only method, path and status: Movement bodies can echo personal data.
async function movementFetch(path: string, apiKey: string, signal: AbortSignal, init: RequestInit = {}): Promise<unknown> {
  const base = (process.env.MOVEMENT_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '');
  const method = init.method ?? 'GET';
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    signal,
  });
  const text = await res.text();
  if (!res.ok) throw new MovementApiError(`${method} ${path} → ${res.status}`, res.status);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new MovementApiError(`${method} ${path} → ${res.status} (response was not JSON)`, 502);
  }
}

// What to answer Movement when its API call failed:
//   retry   → 5xx back to Movement, it retries (1, 5, 30 min)
//   alert   → 5xx too: bad key / IP lock / email matching off; shows as failed in Vercel, needs a human
//   give_up → 200: e.g. 404/422 for this person, retrying won't help
export function classifyFailure(err: unknown): 'retry' | 'alert' | 'give_up' {
  if (!(err instanceof MovementApiError)) return 'retry'; // network error / timeout
  if (err.status === 401 || err.status === 403) return 'alert';
  if (err.status === 429 || err.status >= 500) return 'retry';
  return 'give_up';
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const expectedToken = process.env.MOVEMENT_WEBHOOK_TOKEN;
  const apiKey = process.env.MOVEMENT_API_KEY;
  if (!expectedToken || !apiKey) {
    console.error('[movement-signed][ACTION NEEDED] MOVEMENT_WEBHOOK_TOKEN or MOVEMENT_API_KEY not set');
    return res.status(500).json({ error: 'Server misconfigured' });
  }
  if (!isValidToken(req.query?.token, expectedToken)) return res.status(401).json({ error: 'Unauthorized' });

  const parsed = parseSignedEvent(normaliseBody(req.body), fieldMapWithTestPage(process.env.MOVEMENT_TEST_PAGE_ID));
  if (parsed.kind === 'ignore') {
    console.log(`[movement-signed] ignored: ${parsed.reason}`);
    return res.status(200).json({ ok: true, ignored: parsed.reason });
  }

  const { event } = parsed;
  const tag = `[movement-signed] action=${event.actionId} page=${event.pageId} target=${event.targetId}`;
  const signal = AbortSignal.timeout(TOTAL_DEADLINE_MS);
  try {
    const target = await movementFetch(`/targets/${event.targetId}`, apiKey, signal);
    const plan = buildUpsert(target, event);
    if (plan.kind === 'skip') {
      console.warn(`${tag} skipped: ${plan.reason}`);
      return res.status(200).json({ ok: true, skipped: plan.reason });
    }
    await movementFetch('/targets/upsert', apiKey, signal, { method: 'POST', body: JSON.stringify(plan.body) });
    console.log(`${tag} set ${event.field}=${FIELD_VALUE}`);
    return res.status(200).json({ ok: true, field: event.field });
  } catch (err) {
    const outcome = classifyFailure(err);
    const message = err instanceof MovementApiError ? err.message : err instanceof Error ? err.name : 'unknown error';
    if (outcome === 'alert') {
      console.error(`${tag} [ACTION NEEDED] Movement refused the API key: ${message}`);
      return res.status(503).json({ error: 'Movement API key refused' });
    }
    if (outcome === 'retry') {
      console.error(`${tag} failed, Movement will retry: ${message}`);
      return res.status(502).json({ error: 'Movement API unavailable, retry' });
    }
    console.error(`${tag} failed, not retrying: ${message}`);
    return res.status(200).json({ ok: false, error: 'Movement API rejected the update (see logs)' });
  }
}
