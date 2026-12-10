# Live APAD lookups (JPJ vehicle data by plate)

`PORTAL_ADAPTER=apad` lets connected apps ask for a vehicle's JPJ details by plate number. There is no
JPJ API for this: the gateway uses the iSPKP portal's own eVP **Verify** check, inside a page that an
operator signed in to (docs/ISPKP-EVP-FINDINGS.md has everything that was observed).

**Before turning it on.** CLAUDE.md: no live portal operations until APAD has authorised this gateway.
The adapter refuses to load without `APAD_AUTHORISATION_REF`, and the reference is logged at start.
Setting it is a statement by the operator that the authorisation exists.

## Why it is not the normal worker
iSPKP ends a session on any fresh page load, so a stored session cannot be restored. The normal
worker (a new browser per job from stored state) would always land on the sign-in page, and it exits
at once for this adapter. Instead **one page is kept open** per account by the live runner.

## Running it
On a computer with a screen (the window can be minimised afterwards, not closed):

```bash
PORTAL_ADAPTER=apad APAD_AUTHORISATION_REF="<APAD reference>" DATABASE_URL=... VAULT_KEY=... \
  npm run live -- --tenant <organisation id> --account <account id>
```

The API needs the same `PORTAL_ADAPTER` and `APAD_AUTHORISATION_REF`. `APAD_VEHICLE_CLASS` (default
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

Result fields: `found`, `plate`, `make` (JPJ code, e.g. `PRO`), `model`, `yearMade`, `registeredOn`,
`status`, `engineCc`, `usageType`, `bodyType` (e.g. `MKR`, `JIP`), `seats`, `colour`, `ownerName`.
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
