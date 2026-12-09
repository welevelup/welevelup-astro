import { test } from 'node:test';
import assert from 'node:assert/strict';
import { movementPayload, selectStatusUpdates, type FailedCharge } from '../../api/movement-payment-status.ts';

const failed = (id: string, failedAt: string, customerId = 'cst_1'): FailedCharge => ({ paymentId: id, customerId, failedAt });
const run = (charges: FailedCharge[], over: Partial<Parameters<typeof selectStatusUpdates>[0]> = {}) =>
  selectStatusUpdates({ charges, paidAfter: () => false, lastState: () => null, ...over });

test('a new failure is marked failed with its date', () => {
  assert.deepEqual(run([failed('tr_1', '2026-12-01T09:00:00Z')]), [
    { customerId: 'cst_1', status: 'failed', failedOn: '2026-12-01', stateValue: 'failed:tr_1' },
  ]);
});

test('the same failure is not sent twice', () => {
  assert.deepEqual(run([failed('tr_1', '2026-12-01T09:00:00Z')], { lastState: () => 'failed:tr_1' }), []);
});

test('only the latest failure per donor counts', () => {
  const out = run([failed('tr_1', '2026-11-01T09:00:00Z'), failed('tr_2', '2026-12-01T09:00:00Z')]);
  assert.equal(out.length, 1);
  assert.equal(out[0].stateValue, 'failed:tr_2');
});

test('a donor who paid after the failure is marked ok, once', () => {
  const charges = [failed('tr_1', '2026-12-01T09:00:00Z')];
  assert.deepEqual(run(charges, { paidAfter: () => true, lastState: () => 'failed:tr_1' }), [
    { customerId: 'cst_1', status: 'ok', stateValue: 'ok' },
  ]);
  assert.deepEqual(run(charges, { paidAfter: () => true, lastState: () => 'ok' }), []);
});

test('ok is never written for a donor Movement was never told about', () => {
  assert.deepEqual(run([failed('tr_1', '2026-12-01T09:00:00Z')], { paidAfter: () => true }), []);
});

test('a new failure after ok is marked failed again', () => {
  const out = run([failed('tr_2', '2026-12-05T09:00:00Z')], { lastState: () => 'ok' });
  assert.equal(out[0].status, 'failed');
});

test('payload matches on email and only sends the date when failed', () => {
  assert.deepEqual(movementPayload([{ email: 'a@example.org', status: 'failed', failedOn: '2026-12-01' }, { email: 'b@example.org', status: 'ok' }]), {
    records: [
      { email: 'a@example.org', recurring_payment_status: 'failed', recurring_payment_failed_on: '2026-12-01' },
      { email: 'b@example.org', recurring_payment_status: 'ok' },
    ],
    match_fields: ['email'],
  });
});
