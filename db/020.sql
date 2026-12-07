-- Audit chain under concurrent writes. Idempotent.
-- The chain is verified in id order (src/audit.js), but an id used to be drawn when the row was formed,
-- before the trigger took the chain lock. Two concurrent appends could then take the lock in the
-- opposite order to their ids, linking id n+1 before id n, and a correct log failed verification. The
-- id is now drawn after the lock is held, so id order is chain order. Records written before this change
-- are unaffected: where such a race already happened, verification still reports it.
CREATE OR REPLACE FUNCTION audit_chain() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Serialise appends so two transactions cannot link to the same previous row.
  PERFORM pg_advisory_xact_lock(hashtext('getapad_audit_chain'));
  NEW.id := nextval(pg_get_serial_sequence('audit', 'id'));
  SELECT a.hash INTO NEW.prev_hash FROM audit a WHERE a.hash IS NOT NULL ORDER BY a.id DESC LIMIT 1;
  NEW.prev_hash := coalesce(NEW.prev_hash, '');
  NEW.created_at := clock_timestamp();
  NEW.hash := audit_row_hash(NEW.prev_hash, NEW.id, NEW.tenant_id, NEW.actor, NEW.action, NEW.target, NEW.created_at);
  RETURN NEW;
END $$;
