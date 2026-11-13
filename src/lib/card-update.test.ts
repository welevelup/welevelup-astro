import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decideCardUpdate as decide, type CardPayment, type CardSubscription } from './card-update.ts';

const NOW = new Date('2026-11-10T12:00:00Z');
const decideCardUpdate = (p: CardPayment, s: CardSubscription | null, now = NOW) => decide(p, s, now);
const payment = (over: Partial<CardPayment> = {}): CardPayment => ({
  status: 'paid', paidAt: '2026-11-10T11:00:00Z', sequenceType: 'first', customerId: 'cst_1', mandateId: 'mdt_new',
  metadata: { purpose: 'card-update', subscriptionId: 'sub_1' }, ...over,
});
const sub = (over: Partial<CardSubscription> = {}): CardSubscription => ({ status: 'active', mandateId: 'mdt_old', ...over });

test('a paid card-update first payment moves the subscription to the new mandate', () => {
  assert.deepEqual(decideCardUpdate(payment(), sub()), { action: 'update', subscriptionId: 'sub_1', customerId: 'cst_1', mandateId: 'mdt_new' });
});
test('unpaid payments change nothing', () => {
  for (const status of ['open', 'pending', 'failed', 'expired', 'canceled']) {
    assert.deepEqual(decideCardUpdate(payment({ status }), sub()), { action: 'ignore', reason: 'not-paid' }, status);
  }
});
test('other payments (donations, recurring) are ignored even if paid', () => {
  assert.equal(decideCardUpdate(payment({ sequenceType: 'recurring' }), sub()).action, 'ignore');
  assert.equal(decideCardUpdate(payment({ sequenceType: 'oneoff' }), sub()).action, 'ignore');
  assert.equal(decideCardUpdate(payment({ metadata: {} }), sub()).action, 'ignore');
  assert.equal(decideCardUpdate(payment({ metadata: null }), sub()).action, 'ignore');
  assert.equal(decideCardUpdate(payment({ metadata: { purpose: 'donation', subscriptionId: 'sub_1' } }), sub()).action, 'ignore');
});
test('a first payment from a normal sign-up (no card-update purpose) is never treated as an update', () =>
  assert.equal(decideCardUpdate(payment({ metadata: { subscriptionId: 'sub_1' } }), sub()).action, 'ignore'));
test('no mandate, no customer or no subscription id: ignore', () => {
  assert.equal(decideCardUpdate(payment({ mandateId: undefined }), sub()).action, 'ignore');
  assert.equal(decideCardUpdate(payment({ customerId: undefined }), sub()).action, 'ignore');
  assert.equal(decideCardUpdate(payment({ metadata: { purpose: 'card-update' } }), sub()).action, 'ignore');
});
test('subscription not found under the paying customer is ignored (ownership)', () =>
  assert.deepEqual(decideCardUpdate(payment(), null), { action: 'ignore', reason: 'subscription-not-owned' }));
test('only active subscriptions are updated', () => {
  assert.deepEqual(decideCardUpdate(payment(), sub({ status: 'canceled' })), { action: 'ignore', reason: 'subscription-not-active' });
  assert.equal(decideCardUpdate(payment(), sub({ status: 'pending' })).action, 'ignore');
});
test('idempotent: already on the new mandate means nothing to do', () =>
  assert.deepEqual(decideCardUpdate(payment(), sub({ mandateId: 'mdt_new' })), { action: 'ignore', reason: 'already-updated' }));

test('a paid payment older than 48 hours is a stale replay and is ignored', () => {
  assert.deepEqual(decideCardUpdate(payment({ paidAt: '2026-11-08T11:59:00Z' }), sub()), { action: 'ignore', reason: 'stale-paid' });
  assert.equal(decideCardUpdate(payment({ paidAt: '2026-11-08T12:01:00Z' }), sub()).action, 'update');
});
test('a paid payment with a missing or invalid paidAt is ignored', () => {
  assert.equal(decideCardUpdate(payment({ paidAt: undefined }), sub()).action, 'ignore');
  assert.equal(decideCardUpdate(payment({ paidAt: 'nope' }), sub()).action, 'ignore');
});

test('api/donor-portal/card-webhook.ts carries an identical copy of the pure block', () => {
  const grab = (path: string) => {
    const text = readFileSync(new URL(path, import.meta.url), 'utf8');
    const start = text.indexOf('// ---- pure-start ----');
    const end = text.indexOf('// ---- pure-end ----');
    assert.ok(start >= 0 && end > start, `markers missing in ${path}`);
    return text.slice(start, end);
  };
  assert.equal(grab('../../api/donor-portal/card-webhook.ts'), grab('./card-update.ts'));
});
