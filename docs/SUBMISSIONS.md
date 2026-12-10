# Submissions

A submission sends something to the portal on behalf of an APAD account. Because a portal action
cannot be taken back, the gateway sends nothing without an explicit approval by a named person. It
never sends the same submission twice on its own.

**There is no submission type for the live APAD portal.** The types, `fixture.application` and
`fixture.evp_registration` (docs/EVP.md), target the loopback test portal. Real types (their fields, receipts and selectors) will be defined
only after APAD authorisation, studying the portal with an authorised test account. Submissions are
also switched off unless `SUBMISSIONS_ENABLED=true`. Without it, the console cannot approve and the
worker refuses submit jobs.

## Flow
1. **Draft** (API client, `prepare` scope): `POST /v1/accounts/:id/submissions {type, idempotencyKey, payload}`.
   - The payload is validated against the type's schema and stored encrypted.
   - The response carries `payloadHash`, the SHA-256 of the canonical JSON (keys sorted).
2. **Request** (API client, `submit` scope): `POST /v1/submissions/:id/request {payloadHash}`.
   The hash must match: the client confirms exactly what it is asking for. Status becomes `pending_approval`.
3. **Approve** (console, named operator or owner): the person sees the decrypted payload and its hash.
   - `POST /admin/submissions/:id/approve {tenantId, payloadHash}` sends the hash that was on screen,
     so an approval only ever applies to what was reviewed.
   - The bootstrap token cannot approve (`named_user_required`). Viewers cannot approve. Viewers see the hash and
     status but not the decrypted payload; only operators and owners, who could approve it, see it.
   - The client's `submit` scope, the account's consent and the portal session are checked again.
   - A person can also **decline**.
4. **Send** (worker):
   - Rechecks the scope, the account, `SUBMISSIONS_ENABLED`, and that the stored payload still hashes
     to the approved hash.
   - Marks the submission `submitting` *before* touching the portal, then fills in and submits the
     portal form. The gateway's submission id is entered as the portal's client reference, where the
     portal has one, so the submission can be found again.
5. **Outcome:**
   - `submitted`: the portal accepted it and its receipt is stored (encrypted).
   - `rejected`: the portal refused it with a reason; nothing was recorded.
   - `not_submitted`: certain nothing was sent (signed out before the form, worker stopped before
     sending, payload no longer matching). It is not resent; a person may **approve again**, which
     counts as a new attempt.
   - `uncertain`: anything else, such as a timeout, an error, a blocked redirect, an unreadable
     answer, or the worker stopping mid-send.

## Two-person approval
An organisation can require two different people to approve a submission before it is sent
(**Submissions → Approval rule**), for every submission type or only the types chosen.
- The first approval is recorded and nothing is queued. The submission stays `pending_approval`
  (or `not_submitted`) and the console shows "Waiting for 2nd approval" with who gave the first.
- The second approval must come from a **different** named operator or owner (409 `same_approver`
  otherwise), for the same payload hash. Only then is it queued and sent. Either person, or anyone else
  with write access, can still decline it.
- A first approval counts only while its giver can still approve for the organisation: if their
  console user is revoked or moved, the next approval becomes the first again.
- Approving again after `not_sent` is a new attempt and needs two people again.
- The rule is read when each approval is given, so changing it applies to submissions already
  waiting: turned off, the next approval sends it.
- Operators can turn the rule on or widen it. **Narrowing it or turning it off needs a gateway owner**
  (403 `owner_required`), so one operator cannot switch it off and then approve alone.
- API clients see `approvals: {required, given}` on a waiting submission (never who approved). No webhook
  is sent for a first approval, since the status does not change.
- The sandbox client's own approve shortcut (docs/SANDBOX.md) approves in one step, whatever the rule.

## Uncertain results: reconciliation, never retry
An uncertain submission is **never sent again** by the gateway. Instead it queues a read-only
**reconciliation** job that searches the portal for the client reference.
- If found, the submission becomes `submitted`, with the receipt read from the portal.
- If not found, it becomes `not_submitted`, and a person decides whether to approve it again.
- If the search itself fails, it stays `uncertain`. The console offers **Search portal again** and
  warns people not to resend it by other means until it is resolved.

A database index allows at most one queued or running job per submission, and every state change is
a conditional update from the expected state. So a double click, two console users or two workers
cannot send a submission twice.

## Idempotency
`idempotencyKey` (8 to 100 characters: letters, digits, `._:-`) is unique per API client.
- Repeating a create with the same key and the same payload (in any key order) returns the existing
  submission.
- The same key with a different payload, account or type is refused with 409 `idempotency_conflict`.

## API
- `GET /v1/submission-types`: types with their payload and receipt schemas.
- `POST /v1/accounts/:id/submissions` returns 201, or 200 for an idempotent repeat. Errors:
  - 403 `forbidden`; 503 `portal_adapter_not_enabled`;
  - 400 `unknown_submission_type`, `invalid_idempotency_key`, or `invalid_payload` with `fields`;
  - 409 `idempotency_conflict` or `not_active`.
- `GET /v1/submissions/:id` (`prepare` or `submit` scope) returns
  `{id, accountId, type, status, payloadHash, attempts, approvals, error, receipt, createdAt, updatedAt}`.
  Only the client that created the submission can read it (404 otherwise).
- `POST /v1/submissions/:id/request {payloadHash}` (`submit`): 409 `hash_mismatch` or `invalid_state`.
- `POST /v1/submissions/:id/cancel`: withdraws a draft or a pending request.
- Console:
  - `GET /admin/submissions/:id?tenantId=` returns the submission with its decrypted payload;
  - `POST /admin/submissions/:id/approve`, `/decline`, `/reconcile`. Approve returns 202 `{jobId}` when
    it is queued, or 200 `{approvals:{required:2,given:1}}` for a first approval under the two-person rule.
  - Approve errors: 403 `named_user_required`; 503 `submissions_disabled`; 429 `queue_full`;
    409 `hash_mismatch`, `invalid_state`, `content_purged`, `client_not_permitted`, `no_session`, `needs_reauth`
    or `same_approver`.
  - `PUT /admin/approval-rule {tenantId, twoPerson, types}` (operators and owners): `types` empty means
    every type. Returns the rule with `changed`. 400 `invalid_rule`; 403 `owner_required` to narrow or turn it off.

Audited: `submission.create` (with hash), `submission.request`, `submission.cancel`,
`submission.approve_first` (first approver and hash), `submission.approve` (approver and hash, with
`first=<user>` under the two-person rule), `submission.decline`, `submission.reconcile`, and `tenant.approval_rule`.
Revoking an account cancels its drafts and pending requests, and marks approved-but-unsent ones `not_submitted`.

Payloads and receipts are removed after the organisation's retention period once a submission is final
(default 90 days; docs/RETENTION.md). The record, status, hash and approvals stay, and the client sees
`contentPurged: true`. A `not_submitted` submission whose payload is gone cannot be approved again
(`content_purged`).

## Writing a real submission type (later)
A type supplies `payload` and `receipt` schemas, `submit(page, payload, {reference})` and
`reconcile(page, {reference})`; see the contract in src/portal/adapters.js.
- `submit` may return `{signedIn:false}` only when it is certain nothing was sent.
- If the real portal has no field for a client reference, `reconcile` must find the submission some
  other reliable way. If it cannot, uncertain submissions stay uncertain for a person to resolve on
  the portal.
