# Live APAD lookups (JPJ vehicle data by plate)

`PORTAL_ADAPTER=apad` lets connected apps ask for a vehicle's JPJ details by plate number. There is no
JPJ API for this: the gateway uses the iSPKP portal's own eVP **Verify** check, inside a page that an
operator signed in to (docs/ISPKP-EVP-FINDINGS.md has everything that was observed).

**Before turning it on.** CLAUDE.md: no live portal operations until APAD has authorised this gateway.
Every lookup needs a **recorded APAD authorisation** for the organisation (below); without one in force,
lookups are refused with `not_authorised`.

## Recording APAD's authorisation
In the console, **Accounts → APAD authorisation** (shown when the portal adapter needs it):

1. A gateway **owner**, signed in as themselves (not with the bootstrap token), records what APAD's
   letter says: its reference, the lookup types it covers (`apad.vehicle`), its first and last day, and
   an optional note. The record waits for confirmation and does nothing yet.
2. A **second, different named person** who manages the organisation (another owner, or an operator of
   that organisation) checks it against the letter and confirms it.
3. From then on, lookups of the listed types run for that organisation on and between those days
   (Malaysia time, both days included). Each lookup is checked when it is requested and again when the
   runner takes it, so revoking a record or letting it end stops lookups that are already queued (they
   fail with `not_authorised`).

Records are never edited. To extend or correct one, record a new one (it also needs confirming); to
withdraw one, **Revoke** it with a reason (any operator of the organisation may). The audit log keeps
every record, confirmation and revocation with the reference (`portal_authorisation.*`); the note is
not copied into the audit. Alerts: `authorisation_unconfirmed` while a record waits for its second
person, and `authorisation_expiring` from 30 days before the last day if no confirmed record follows it
(docs/ALERTS.md). Sandbox organisations never use the portal and need none.

API (console sessions): `GET /admin/portal-authorisations?tenantId`, `POST /admin/portal-authorisations
{tenantId,adapter:"apad",reference,lookups,validFrom,validUntil,note?}` (owners), `POST
/admin/portal-authorisations/:id/confirm {tenantId}` and `POST /admin/portal-authorisations/:id/revoke
{tenantId,reason}`.

## Why it is not the normal worker
iSPKP ends a session on any fresh page load, so a stored session cannot be restored. The normal
worker (a new browser per job from stored state) would always land on the sign-in page, and it exits
at once for this adapter. Instead **one page is kept open** per account by the live runner.

## Running it
On a computer with a screen (the window can be minimised afterwards, not closed):

```bash
PORTAL_ADAPTER=apad DATABASE_URL=... VAULT_KEY=... \
  npm run live -- --tenant <organisation id> --account <account id>
```

The API needs the same `PORTAL_ADAPTER`. At start the runner logs the authorisations in force for the
organisation, and warns if there are none. `APAD_VEHICLE_CLASS` (default
`PRIVATE`) is the licence class row used to reach eVP Registration.

1. A browser window opens at the iSPKP sign-in page, limited to the portal and the CAPTCHA's origins.
2. **A person signs in**: user ID, password and the "I'm not a robot" check. The gateway never types
   portal credentials and never touches the CAPTCHA, and it does not store portal passwords for
   signing in. There is no unattended sign-in.
3. Once signed in, the account's session shows as valid and the runner takes that account's queued
   lookups one at a time. Everything after sign-in is unattended.
   A lookup that runs past the job timeout (`WORKER_JOB_TIMEOUT_MS`, default 60 s) fails with
   `job_timeout`; its steps cannot be cancelled, so the runner takes no further job until they have
   stopped acting in the page.
4. When the portal signs the person out (its idle timer is 60 minutes; a sign-in elsewhere with the
   same user probably does it too), the session shows "Sign-in needed", new lookups are refused with
   `needs_reauth`, and queued ones wait. Sign in again in the same window to resume. The runner does
   nothing to keep the portal session alive between jobs.
5. Closing the window or stopping the runner ends the session.

## For apps
Nothing changes from docs/API.md: `POST /v1/accounts/:id/lookup {"type":"apad.vehicle","input":{"plate":"ABC1234"}}`
returns a job id; `GET /v1/jobs/:id` (or a webhook, docs/WEBHOOKS.md) delivers the result. The SDK's
`lookupVehicleByPlate` finds the type by its `{plate}` shape.

Bulk lookups (docs/BATCHES.md) work too: `POST /v1/accounts/:id/batches {"type":"apad.vehicle","items":[...]}`.
The runner queues that account's items a few at a time and runs them one by one in the kept page, with
the same checks as single lookups. While the page is signed out, the runner queues nothing more and the
remaining items wait; they continue after the person signs in again (with the normal worker, a session
needing sign-in stops the batch instead). Items queued together may run in any order. A batch for an
account with no runner running waits until one is started for it.

Result fields: `found`, `plate`, `make` (JPJ code, e.g. `PRO`), `model`, `yearMade`, `registeredOn`,
`status`, `engineCc`, `usageType`, `bodyType` (e.g. `MKR`, `JIP`), `seats`, `colour`, `ownerName`.
`ownerName` is personal data: it is `null` unless the client holds `personal_data` on the account
(docs/API.md, Personal data).
The owner's address and the chassis and engine numbers are deliberately not returned. A plate JPJ does
not know gives `found:false`. A lookup takes about 3 to 20 seconds.

## What the adapter does on the portal
Dashboard → Intermediation Business Licensing → EVP Registration → picks the licence class → Next →
Add Information → types the plate → Verify → reads the portal's own reply → Cancel. It moves inside
the app only (no page loads), never clicks Save or Save & Next, and creates no application or draft.
Only lookups exist: there are no submissions for this adapter.

## Not yet verified
The adapter's steps and selectors were each exercised by hand in a signed-in session, and the runner
is tested end to end against a fake portal (`test/live-integration.test.js`). The runner has **not**
yet been run against the real portal, so the first real run should be watched. In particular: whether
the sign-in page works with only the approved origins (fonts and a phone-input script from other
origins are blocked), and how the portal behaves when the same user is signed in elsewhere.
