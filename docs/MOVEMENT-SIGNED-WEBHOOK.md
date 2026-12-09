# Movement webhook: mark petition signers (`/api/movement-signed`)

When someone signs a petition in Movement, this function sets the custom field
`signed_<campaign> = yes` on that person. The Liquid in emails
(`{% if signed_holloway == 'yes' %}`) then works for new signers too, with no manual CSV import.

## How it works
1. Movement → Settings → Webhooks sends the topic **Page action survey** to
   `https://welevelup.org/api/movement-signed?token=<MOVEMENT_WEBHOOK_TOKEN>`. It arrives about a minute after the signature.
   Use exactly this host and path: no `www.` and no trailing slash. Both redirect (308), Movement does not follow redirects, and the event would be lost.
2. The function checks the token. Movement doesn't sign its webhooks, so the token in the URL is the only protection.
3. It maps `page.id` to a field using `SIGNED_FIELD_BY_PAGE_ID` in `api/movement-signed.ts`.
4. It reads the person (`GET /targets/{id}`) and upserts the **same** name, external_id and email, plus the field.
   - If the person has no `external_id`, it matches on email. Movement support has to enable email matching for the API key.
   - If the person has an `external_id`, it matches on that and also sends the email.
   - It skips the person, and logs why, when the first or last name is missing (so names are never blanked), or when the id or email in the lookup doesn't match the webhook.
5. Answers: 200 when done or ignored. 502 when the Movement API is down or times out, so Movement retries at 1, 5 and 30 min.
   503 plus an `[ACTION NEEDED]` log when Movement refuses the key (401/403). Other Movement 4xx: 200, with the status logged.
   Logs never include emails, names or Movement response bodies.

## Env vars (Vercel, Production)
| Var | What |
|---|---|
| `MOVEMENT_API_KEY` | Movement API key. Keys can be IP-locked, so ask support for one that works from Vercel. |
| `MOVEMENT_WEBHOOK_TOKEN` | At least 32 random bytes (`openssl rand -hex 32`). Use the same value in the webhook URL in Movement. Never paste the full URL in tickets or chat. Rotate it if logs are shared. |
| `MOVEMENT_TEST_PAGE_ID` | Optional, testing only: a closed test page id (e.g. `1397`, "TEST diseño - Islington") that also sets `signed_holloway`. Remove it after testing. |
| `MOVEMENT_API_BASE` | Optional. Defaults to `https://levelup.yourmovement.org/api`. |

## New petition
Add one line to `SIGNED_FIELD_BY_PAGE_ID`: the page id is in the admin URL `/admin/flows/<id>`.
Create the custom field in Movement first (Settings → Custom fields, type Text).

## Not verified yet (check on the first real test)
The response shape of `GET /targets/{id}` isn't documented. The code accepts a bare object or one wrapped in `target`/`data`.
It is also unknown whether upsert accepts the custom field slug as a key inside `record`. After the first test signature,
check in Movement that the person has `signed_holloway = yes` and that the name, email and other fields didn't change.

## Logs
Vercel → Logs, filter `[movement-signed]`. Each event logs one line: set, ignored, skipped or failed.

## Tests
`npm test`

Docs: https://developers.yourmovement.org/docs/webhooks · https://developers.yourmovement.org/reference/post_targets_upsert
