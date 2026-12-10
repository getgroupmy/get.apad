# Administrator access

Bootstrap with ADMIN_TOKEN from the local console, create an organisation and named owner, operator or viewer accounts in Admins. Owners are global; operators can manage only one assigned organisation; viewers can read only that organisation. Passwords are salted scrypt hashes. Session tokens are stored as hashes in PostgreSQL, expire after eight hours, and are invalidated on logout or administrator revocation. Console keeps bearer tokens in memory only; reloading requires sign-in. The bootstrap token remains a privileged fallback and must be secured and rotated externally. Sign-in throttling and API rate limits are kept in PostgreSQL, so they hold across every gateway instance: 10 password attempts a minute per address and 60 overall (the code step is counted separately), and 10 password attempts per username per 15 minutes. The per-username limit means anyone can hold a known username at its limit with wrong passwords; the user waits up to 15 minutes, and the bootstrap token still works. Viewers see a submission's hash and status but not its decrypted payload, which only people who could approve it (operators and owners) see. APAD accounts can be registered only with a consent confirmation and an evidence reference (for example a signed authorisation letter); who recorded it and when is stored. Accounts without consent are never served to API clients. Revoking an account wipes its stored credentials and ends its assignments. API client keys can be rotated (the old key stops at once) or revoked. Audit records are append-only (database triggers refuse updates, deletes and truncation) and hash-chained; owners can verify the chain under Activity and should keep the latest hash outside the system, since the chain alone cannot reveal removal of the newest records. A database owner can still disable the triggers, so production should run the gateway with a database role that does not own the audit table. Two-step sign-in (TOTP, RFC 6238) is required for named users unless MFA_REQUIRED=false. After a password-only sign-in a user can only reach the setup screen: scan the QR code (or type the key) into an authenticator app and enter a code to turn it on, which also signs out that user's other sessions. Later sign-ins return a five-minute challenge after the password; the session is issued only for a valid code. Each code works once, a challenge allows five wrong codes, and the code step has its own per-IP throttle. MFA secrets are sealed with VAULT_KEY. Owners can reset another user's two-step sign-in (for a lost phone), which ends that user's sessions; it is audited. The bootstrap ADMIN_TOKEN cannot use two-step sign-in and bypasses it, so use it only to create the first named owner and keep it offline. Current limitations: no recovery codes or self-service password changes or reset. Do not expose publicly or enter real APAD credentials. Live portal adapter is disabled; portal sessions are captured only by a person signing in with scripts/reauth.js (docs/PORTAL.md). PostgreSQL integration tests are configured in CI.

## Sign-in sessions
A console session lasts 8 hours. Each records when and from which address and browser it signed in, and
when it was last used (updated at most once a minute). **Overview → Your sign-ins** lists a named
user's own sessions; the bootstrap token has none (400 named_user_required).
- GET /admin/session/list returns {sessions:[{id,current,createdAt,lastSeenAt,expiresAt,ip,device,twoStep}]}.
  `device` is a short description such as "Firefox on Windows". No route returns a session's token.
- POST /admin/session/end {sessionId} ends one of your own sessions (404 not_found for anyone else's);
  ending the current one signs you out.
- POST /admin/session/end-others ends all your sessions but this one, and any pending two-step sign-in. Returns {ended}.
- POST /admin/session/password {currentPassword,newPassword} changes your password and ends your other
  sessions; this one stays. 403 wrong_password, 400 invalid_password (12–256 characters) or same_password,
  429 try_again_later (the sign-in throttles apply). Returns {ended}.
- Owners: GET /admin/users lists each user's open `sessions` and `last_seen_at`. GET /admin/users/:id/sessions
  lists them; POST /admin/users/:id/sessions/end signs the user out everywhere (not yourself: 400
  invalid_target) without revoking them. Use it for a lost or shared device; revoke the user to stop them
  signing in at all.
- Audited: admin.sign_in (with session id and whether a code was used), admin.sign_out, admin.session_end,
  admin.session_end_others, admin.sessions_end (by an owner, with the count) and admin.password_change.
  A user's records go to their organisation's audit log; owners' to the gateway log.
- Expired sessions are deleted by housekeeping, so their addresses are not kept beyond 8 hours plus one run.

APAD authorisation (Accounts tab, live `apad` adapter only): an owner records APAD's reference, the lookups it covers and its dates; a second named person confirms it before any lookup runs. Revoke stops lookups at once. Details in docs/LIVE.md.
