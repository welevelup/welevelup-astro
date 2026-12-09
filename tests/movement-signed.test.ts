// Run: npm test
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import handler, {
  buildUpsert,
  classifyFailure,
  fieldMapWithTestPage,
  isValidToken,
  MovementApiError,
  normaliseBody,
  parseSignedEvent,
  SIGNED_FIELD_BY_PAGE_ID,
} from '../api/movement-signed.ts';

const TOKEN = 'test-token-0123456789abcdef';
const EMAIL = 'test@example.org';

// Shape from https://developers.yourmovement.org/docs/webhooks (page action survey).
function surveyPayload(overrides: Record<string, unknown> = {}) {
  return {
    topic: 'page_action',
    event: 'survey',
    page: { id: 449, name: 'Islington Council: Finish Holloway women’s centre', url: 'https://example.org/p/x' },
    action: { id: 100, action_id: 20, kind: 'survey', name: 'Sign the petition', taken_at: '2026-12-09T09:21:26Z', responses: [] },
    attribution: {},
    target: { id: 104, external_id: null, name: 'Test Person', email: EMAIL, organisations: [] },
    ...overrides,
  };
}

const EVENT = { targetId: 104, targetEmail: EMAIL, field: 'signed_holloway' };

// ---------- pure functions ----------

test('maps a Holloway signature to signed_holloway', () => {
  assert.deepEqual(parseSignedEvent(surveyPayload()), {
    kind: 'process',
    event: { actionId: 100, pageId: 449, targetId: 104, targetEmail: EMAIL, field: 'signed_holloway' },
  });
});

test('ignores unmapped pages, donations, unidentified signers and non-objects', () => {
  assert.equal(parseSignedEvent(surveyPayload({ page: { id: 999 } })).kind, 'ignore');
  assert.equal(parseSignedEvent(surveyPayload({ event: 'donate', action: { id: 1, kind: 'donate' } })).kind, 'ignore');
  assert.equal(parseSignedEvent(surveyPayload({ target: null })).kind, 'ignore');
  for (const body of [null, 'x', [], 42]) assert.equal(parseSignedEvent(body).kind, 'ignore');
});

test('every mapped field is a signed_ slug and the test page is not in the real map', () => {
  for (const field of Object.values(SIGNED_FIELD_BY_PAGE_ID)) assert.match(field, /^signed_[a-z_]+$/);
  assert.equal(SIGNED_FIELD_BY_PAGE_ID[1397], undefined);
});

test('test page is mapped only when MOVEMENT_TEST_PAGE_ID is set', () => {
  assert.equal(fieldMapWithTestPage(undefined)[1397], undefined);
  assert.equal(fieldMapWithTestPage('1397')[1397], 'signed_holloway');
  assert.equal(fieldMapWithTestPage('201')[201], 'signed_pregnancy_in_prison'); // never overrides a real page
  assert.equal(fieldMapWithTestPage('abc'), SIGNED_FIELD_BY_PAGE_ID);
});

test('normaliseBody parses string and Buffer JSON bodies', () => {
  assert.deepEqual(normaliseBody('{"a":1}'), { a: 1 });
  assert.deepEqual(normaliseBody(Buffer.from('{"a":1}')), { a: 1 });
  assert.equal(normaliseBody('not json'), null);
  const obj = { a: 1 };
  assert.equal(normaliseBody(obj), obj);
});

test('upsert by external_id keeps the existing names and only adds the field', () => {
  const plan = buildUpsert({ id: 104, first_name: 'Ana', last_name: 'Diaz', external_id: 'M1', email: EMAIL }, EVENT);
  assert.deepEqual(plan, {
    kind: 'upsert',
    body: { record: { external_id: 'M1', first_name: 'Ana', last_name: 'Diaz', email: EMAIL, signed_holloway: 'yes' } },
  });
});

test('upsert by email when there is no external_id (wrapped response)', () => {
  const plan = buildUpsert({ data: { id: 104, first_name: 'Ana', last_name: 'Diaz', external_id: null, email: 'TEST@example.org' } }, EVENT);
  assert.deepEqual(plan, {
    kind: 'upsert',
    body: { record: { email: 'TEST@example.org', first_name: 'Ana', last_name: 'Diaz', signed_holloway: 'yes' }, match_fields: ['email'] },
  });
});

test('skips instead of touching the wrong person or blanking names', () => {
  const ok = { id: 104, first_name: 'Ana', last_name: 'Diaz', email: EMAIL };
  assert.equal(buildUpsert({ ...ok, id: 999 }, EVENT).kind, 'skip'); // different person
  assert.equal(buildUpsert({ ...ok, email: 'other@example.org' }, EVENT).kind, 'skip'); // email mismatch
  assert.equal(buildUpsert({ id: 104, first_name: 'Ana', email: EMAIL }, EVENT).kind, 'skip'); // no last name
  assert.equal(buildUpsert({ id: 104, first_name: 'Ana', last_name: 'Diaz' }, EVENT).kind, 'skip'); // no id to match
  assert.equal(buildUpsert(null, EVENT).kind, 'skip');
});

test('token check', () => {
  assert.equal(isValidToken('abc', 'abc'), true);
  assert.equal(isValidToken('abd', 'abc'), false);
  assert.equal(isValidToken('ab', 'abc'), false);
  assert.equal(isValidToken(undefined, 'abc'), false);
  assert.equal(isValidToken('abc', undefined), false);
  assert.equal(isValidToken(['abc'], 'abc'), false);
});

test('failure classification follows Movement retry rules', () => {
  assert.equal(classifyFailure(new MovementApiError('x', 500)), 'retry');
  assert.equal(classifyFailure(new MovementApiError('x', 429)), 'retry');
  assert.equal(classifyFailure(new TypeError('fetch failed')), 'retry');
  assert.equal(classifyFailure(new MovementApiError('x', 401)), 'alert');
  assert.equal(classifyFailure(new MovementApiError('x', 403)), 'alert');
  assert.equal(classifyFailure(new MovementApiError('x', 404)), 'give_up');
  assert.equal(classifyFailure(new MovementApiError('x', 422)), 'give_up');
});

// ---------- handler with stubbed fetch ----------

type Reply = { status: number; body: string };
const realFetch = globalThis.fetch;
const logged: string[] = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };
let calls: { url: string; method: string; body?: string }[] = [];

function stubFetch(replies: (Reply | Error)[]) {
  calls = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body as string | undefined });
    const next = replies.shift();
    if (!next) throw new Error('unexpected fetch');
    if (next instanceof Error) throw next;
    return new Response(next.body, { status: next.status });
  }) as typeof fetch;
}

function fakeRes() {
  const out: { statusCode: number; json: unknown } = { statusCode: 0, json: undefined };
  const res = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(body: unknown) {
      out.json = body;
      return res;
    },
  };
  return { res, out };
}

async function run(body: unknown, token = TOKEN, method = 'POST') {
  const { res, out } = fakeRes();
  await handler({ method, query: { token }, body } as never, res as never);
  return out;
}

const PERSON = JSON.stringify({ id: 104, first_name: 'Ana', last_name: 'Diaz', external_id: 'M1', email: EMAIL });

beforeEach(() => {
  process.env.MOVEMENT_WEBHOOK_TOKEN = TOKEN;
  process.env.MOVEMENT_API_KEY = 'key';
  delete process.env.MOVEMENT_TEST_PAGE_ID;
  logged.length = 0;
  for (const k of ['log', 'warn', 'error'] as const) console[k] = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(console, realConsole);
  // Personal data must never reach the logs.
  for (const line of logged) {
    assert.ok(!line.includes(EMAIL), `email leaked into logs: ${line}`);
    assert.ok(!line.includes('Diaz'), `name leaked into logs: ${line}`);
  }
});

test('handler: happy path reads the person then upserts the field', async () => {
  stubFetch([{ status: 200, body: PERSON }, { status: 200, body: '{}' }]);
  const out = await run(surveyPayload());
  assert.equal(out.statusCode, 200);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'GET https://levelup.yourmovement.org/api/targets/104',
    'POST https://levelup.yourmovement.org/api/targets/upsert',
  ]);
  assert.equal(JSON.parse(calls[1].body ?? '{}').record.signed_holloway, 'yes');
});

test('handler: rejects bad token, wrong method and missing config', async () => {
  stubFetch([]);
  assert.equal((await run(surveyPayload(), 'wrong')).statusCode, 401);
  assert.equal((await run(surveyPayload(), TOKEN, 'GET')).statusCode, 405);
  delete process.env.MOVEMENT_API_KEY;
  assert.equal((await run(surveyPayload())).statusCode, 500);
  assert.equal(calls.length, 0);
});

test('handler: unmapped page is acknowledged without calling Movement', async () => {
  stubFetch([]);
  assert.equal((await run(surveyPayload({ page: { id: 999 } }))).statusCode, 200);
  assert.equal(calls.length, 0);
});

test('handler: Movement 5xx, 429 or network error → 502 so Movement retries', async () => {
  stubFetch([{ status: 500, body: `{"error":"boom ${EMAIL}"}` }]);
  assert.equal((await run(surveyPayload())).statusCode, 502);
  stubFetch([{ status: 200, body: PERSON }, { status: 429, body: '' }]);
  assert.equal((await run(surveyPayload())).statusCode, 502);
  stubFetch([new TypeError('fetch failed')]);
  assert.equal((await run(surveyPayload())).statusCode, 502);
});

test('handler: 401/403 from Movement → 503 and ACTION NEEDED log', async () => {
  stubFetch([{ status: 403, body: '{"error":"ip not allowed"}' }]);
  assert.equal((await run(surveyPayload())).statusCode, 503);
  assert.ok(logged.some((l) => l.includes('[ACTION NEEDED]')));
});

test('handler: 404/422 from Movement → 200 (retrying would not help), body not logged', async () => {
  stubFetch([{ status: 200, body: PERSON }, { status: 422, body: `{"record":{"email":"${EMAIL}","last_name":"Diaz"}}` }]);
  assert.equal((await run(surveyPayload())).statusCode, 200);
});

test('handler: skip does not call upsert', async () => {
  stubFetch([{ status: 200, body: JSON.stringify({ id: 104, first_name: 'Ana', email: EMAIL }) }]);
  assert.equal((await run(surveyPayload())).statusCode, 200);
  assert.equal(calls.length, 1);
});

test('handler: test page works only with MOVEMENT_TEST_PAGE_ID', async () => {
  stubFetch([]);
  assert.equal((await run(surveyPayload({ page: { id: 1397 } }))).statusCode, 200);
  assert.equal(calls.length, 0);
  process.env.MOVEMENT_TEST_PAGE_ID = '1397';
  stubFetch([{ status: 200, body: PERSON }, { status: 200, body: '{}' }]);
  assert.equal((await run(surveyPayload({ page: { id: 1397 } }))).statusCode, 200);
  assert.equal(calls.length, 2);
});
