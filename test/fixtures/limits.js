// Sign-in throttles are shared through the database (db/007.sql), so test runs against the same
// database would otherwise use up each other's allowance. Each test that signs in starts them full.
export async function resetSignInLimits(db){
 await db.query("DO $$BEGIN IF to_regclass('rate_limits') IS NOT NULL THEN DELETE FROM rate_limits WHERE key LIKE 'login-%' OR key LIKE 'mfa-%'; END IF; END$$");
}
