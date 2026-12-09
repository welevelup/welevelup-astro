import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isBefore, selectSuspensions, type SuspendInput, type FailedRecurring, type PaidRecord } from './suspend-unpaid.ts';

const NOW = new Date('2026-11-13T10:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86400000).toISOString();
const failure = (over: Partial<FailedRecurring> = {}): FailedRecurring => ({
  paymentId: 'tr_1', customerId: 'cst_1', subscriptionId: 'sub_1', sequenceType: 'recurring', failedAt: daysAgo(14), ...over,
});
const run = (failures: FailedRecurring[], over: Partial<SuspendInput> = {}) =>
  selectSuspensions({ failures, paid: [], subscriptionStatus: () => 'active', alreadyClaimed: () => false, now: NOW, ...over });
const paid = (over: Partial<PaidRecord> = {}): PaidRecord => ({ customerId: 'cst_1', subscriptionId: 'sub_1', sequenceType: 'recurring', paidAt: daysAgo(1), ...over });

test('suspends an active subscription 14 days after an unpaid failure', () => {
  assert.deepEqual(run([failure()]), [{ subscriptionId: 'sub_1', customerId: 'cst_1', paymentId: 'tr_1' }]);
});
test('does nothing before day 14', () => assert.deepEqual(run([failure({ failedAt: daysAgo(13.9) })]), []));
test('a payment after the failure on the same subscription protects it', () =>
  assert.deepEqual(run([failure()], { paid: [paid()] }), []));
test('a card-update first payment after the failure protects it', () =>
  assert.deepEqual(run([failure()], { paid: [paid({ sequenceType: 'first', subscriptionId: '' })] }), []));
test('a one-off gift does not protect a monthly subscription', () =>
  assert.equal(run([failure()], { paid: [paid({ sequenceType: 'oneoff', subscriptionId: '' })] }).length, 1));
test('a payment before the failure does not protect it', () =>
  assert.equal(run([failure()], { paid: [paid({ paidAt: daysAgo(20) })] }).length, 1));
test('a payment on another subscription of the same donor does not protect this one', () =>
  assert.equal(run([failure()], { paid: [paid({ subscriptionId: 'sub_other' })] }).length, 1));
test('already cancelled, pending or unknown subscriptions are left alone', () => {
  for (const status of ['canceled', 'pending', 'suspended', 'completed', null]) {
    assert.deepEqual(run([failure()], { subscriptionStatus: () => status }), [], String(status));
  }
});
test('abandoned checkouts and sign-ups never suspend anything', () => {
  assert.deepEqual(run([failure({ sequenceType: 'oneoff', subscriptionId: '' })]), []);
  assert.deepEqual(run([failure({ sequenceType: 'first' })]), []);
});
test('a failure without a subscription id is skipped', () => assert.deepEqual(run([failure({ subscriptionId: '' })]), []));
test('only the newest failure counts: a recent one keeps the subscription alive', () => {
  const out = run([failure({ paymentId: 'tr_old', failedAt: daysAgo(40) }), failure({ paymentId: 'tr_new', failedAt: daysAgo(5) })]);
  assert.deepEqual(out, []);
});
test('one suspension per subscription even with several old failures', () => {
  const out = run([failure({ paymentId: 'tr_a', failedAt: daysAgo(40) }), failure({ paymentId: 'tr_b', failedAt: daysAgo(15) })]);
  assert.deepEqual(out.map((s) => s.paymentId), ['tr_b']);
});
test('an already claimed subscription is not suspended twice', () =>
  assert.deepEqual(run([failure()], { alreadyClaimed: () => true }), []));
test('input is not mutated', () => {
  const failures = [failure()];
  const snapshot = JSON.stringify(failures);
  run(failures);
  assert.equal(JSON.stringify(failures), snapshot);
});

test('api/suspend-unpaid-subscriptions.ts carries an identical copy of the pure block', () => {
  const grab = (path: string) => {
    const text = readFileSync(new URL(path, import.meta.url), 'utf8');
    const start = text.indexOf('// ---- pure-start ----');
    const end = text.indexOf('// ---- pure-end ----');
    assert.ok(start >= 0 && end > start, `markers missing in ${path}`);
    return text.slice(start, end);
  };
  assert.equal(grab('../../api/suspend-unpaid-subscriptions.ts'), grab('./suspend-unpaid.ts'));
});

test('isBefore compares parsed dates, not strings', () => {
  assert.equal(isBefore('2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z'), true);
  assert.equal(isBefore('2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z'), false);
  assert.equal(isBefore('2026-11-02T00:00:00.000Z', '2026-11-02T01:00:00+01:00'), false);
  assert.equal(isBefore('2026-11-02T00:30:00+01:00', '2026-11-02T00:00:00Z'), true);
  assert.equal(isBefore('garbage', '2026-11-02T00:00:00Z'), false);
});
