import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  classifyFailure, buildClassification,
  type ClassifyContext, type CustomerFacts, type FailureInput, type PaidFact,
} from './classify-failures.ts';

const NOW = new Date('2026-11-13T10:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86400000).toISOString();
const baseFacts: CustomerFacts = {
  subscriptionsChecked: true, hasActiveSubscription: true, hasLiveSubscription: true,
  hasCancelledSubscription: false, mandateValid: true, everPaid: true,
};
const fail = (over: Partial<FailureInput> = {}): FailureInput => ({
  paymentId: 'tr_1', customerId: 'cst_1', sequenceType: 'recurring', failedAt: daysAgo(5), ...over,
});
const ctx = (over: { facts?: Partial<CustomerFacts> | null; paid?: PaidFact[]; sent?: string[]; enabled?: boolean } = {}): ClassifyContext => ({
  facts: new Map(over.facts === null ? [] : [['cst_1', { ...baseFacts, ...over.facts }]]),
  paid: new Map(over.paid ? [['cst_1', over.paid]] : []),
  sentStages: new Set(over.sent ?? []),
  remindersEnabled: over.enabled ?? true,
  now: NOW,
});
const type = (i: FailureInput, c: ClassifyContext) => classifyFailure(i, c);

test('recent failed monthly charge', () => assert.equal(type(fail(), ctx()), 'monthly-charge-failed'));
test('monthly charge unpaid for 14+ days', () => assert.equal(type(fail({ failedAt: daysAgo(14) }), ctx()), 'unpaid-after-reminders'));
test('13 days is still a plain failed charge', () => assert.equal(type(fail({ failedAt: daysAgo(13) }), ctx()), 'monthly-charge-failed'));
test('dead mandate wins over age', () => assert.equal(type(fail({ failedAt: daysAgo(20) }), ctx({ facts: { mandateValid: false } })), 'dead-mandate'));
test('a later monthly payment means paid-since', () =>
  assert.equal(type(fail(), ctx({ paid: [{ paidAt: daysAgo(1), sequenceType: 'recurring' }] })), 'paid-since'));
test('a later card-update first payment means paid-since', () =>
  assert.equal(type(fail(), ctx({ paid: [{ paidAt: daysAgo(1), sequenceType: 'first' }] })), 'paid-since'));
test('a later one-off gift does not fix a monthly charge', () =>
  assert.equal(type(fail(), ctx({ paid: [{ paidAt: daysAgo(1), sequenceType: 'oneoff' }] })), 'monthly-charge-failed'));
test('a payment BEFORE the failure does not count', () =>
  assert.equal(type(fail(), ctx({ paid: [{ paidAt: daysAgo(9), sequenceType: 'recurring' }] })), 'monthly-charge-failed'));
test('only cancelled subscriptions means cancelled', () =>
  assert.equal(type(fail(), ctx({ facts: { hasLiveSubscription: false, hasActiveSubscription: false, hasCancelledSubscription: true } })), 'cancelled'));
test('cancelled one but another live: not cancelled', () =>
  assert.equal(type(fail(), ctx({ facts: { hasCancelledSubscription: true } })), 'monthly-charge-failed'));
test('unreadable subscriptions are unknown, never guessed', () => {
  assert.equal(type(fail(), ctx({ facts: { subscriptionsChecked: false } })), 'unknown');
  assert.equal(type(fail(), ctx({ facts: null })), 'unknown');
});
test('failed first payment, sign-up never completed', () =>
  assert.equal(type(fail({ sequenceType: 'first' }), ctx({ facts: { hasActiveSubscription: false, everPaid: false } })), 'signup-never-completed'));
test('active subscription that never paid is our problem', () =>
  assert.equal(type(fail({ sequenceType: 'first' }), ctx({ facts: { everPaid: false } })), 'active-never-charged'));
test('one-off checkout never finished', () => assert.equal(type(fail({ sequenceType: 'oneoff' }), ctx({ facts: null })), 'abandoned-checkout'));
test('one-off checkout then paid within 7 days', () =>
  assert.equal(type(fail({ sequenceType: 'oneoff' }), ctx({ paid: [{ paidAt: daysAgo(3), sequenceType: 'oneoff' }] })), 'abandoned-then-paid'));
test('one-off checkout then paid after 7 days is still abandoned', () =>
  assert.equal(type(fail({ sequenceType: 'oneoff', failedAt: daysAgo(20) }), ctx({ paid: [{ paidAt: daysAgo(2), sequenceType: 'oneoff' }] })), 'abandoned-checkout'));

test('buildClassification counts, ages and email status; exposes no personal fields', () => {
  const result = buildClassification(
    [fail({ paymentId: 'tr_a', failedAt: daysAgo(4) }), fail({ paymentId: 'tr_b', sequenceType: 'oneoff', customerId: 'cst_x' })],
    ctx({ sent: ['tr_a:3'] }),
  );
  assert.equal(result.counts['monthly-charge-failed'], 1);
  assert.equal(result.counts['abandoned-checkout'], 1);
  assert.equal(result.counts.unknown, 0);
  assert.deepEqual(result.rows[0], { id: 'tr_a', type: 'monthly-charge-failed', ageDays: 4, emailStatus: 'sent-day-3' });
  assert.equal(result.rows[1].emailStatus, 'not-applicable');
  assert.deepEqual(Object.keys(result.rows[0]).sort(), ['ageDays', 'emailStatus', 'id', 'type']);
});

test('emailStatus reflects the reminders flag and age', () => {
  const off = buildClassification([fail()], ctx({ enabled: false }));
  assert.equal(off.rows[0].emailStatus, 'switched-off');
  const young = buildClassification([fail({ failedAt: daysAgo(1) })], ctx());
  assert.equal(young.rows[0].emailStatus, 'not-due-yet');
  const due = buildClassification([fail()], ctx());
  assert.equal(due.rows[0].emailStatus, 'not-sent');
});

test('api/admin-classify-failures.ts carries an identical copy of the pure block', () => {
  const grab = (path: string) => {
    const text = readFileSync(new URL(path, import.meta.url), 'utf8');
    const start = text.indexOf('// ---- pure-start ----');
    const end = text.indexOf('// ---- pure-end ----');
    assert.ok(start >= 0 && end > start, `markers missing in ${path}`);
    return text.slice(start, end);
  };
  assert.equal(grab('../../api/admin-classify-failures.ts'), grab('./classify-failures.ts'));
});
