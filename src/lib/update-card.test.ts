import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { isValidSubscriptionId, verifyToken, RATE_LIMIT_MAX } from '../../api/donor-portal/update-card.ts';

const sign = (payload: object, secret = 's') => {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
};

test('subscription ids must look like sub_ followed by letters or digits', () => {
  assert.equal(isValidSubscriptionId('sub_abc123'), true);
  for (const bad of ['', 'sub_', 'abc', 'sub_a/../b', 'sub_a b', 'cst_abc', 'sub_a?x=1']) assert.equal(isValidSubscriptionId(bad), false, bad);
});

test('a valid unexpired token verifies', () => {
  assert.ok(verifyToken(sign({ exp: Date.now() + 60_000 }), 's'));
});
test('tokens with missing, non-numeric or past exp are invalid', () => {
  assert.equal(verifyToken(sign({}), 's'), null);
  assert.equal(verifyToken(sign({ exp: '9999999999999' }), 's'), null);
  assert.equal(verifyToken(sign({ exp: null }), 's'), null);
  assert.equal(verifyToken(sign({ exp: Date.now() - 1 }), 's'), null);
});
test('a token signed with another secret is invalid', () => {
  assert.equal(verifyToken(sign({ exp: Date.now() + 60_000 }, 'other'), 's'), null);
});
test('the rate limit is 3 attempts per hour', () => assert.equal(RATE_LIMIT_MAX, 3));
