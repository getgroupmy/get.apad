-- Two-person approval (src/two-person.js). Idempotent.
-- An organisation can require two different named console users to approve a submission before it is
-- sent: for every submission type (two_person_types empty) or only the listed ones. The first approval
-- is kept on the submission with the attempt it belongs to, so a submission approved again after
-- "not sent" needs two people again. Nothing is queued until the second approval.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS two_person boolean NOT NULL DEFAULT false;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS two_person_types text[] NOT NULL DEFAULT '{}';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS two_person_changed_by text;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS two_person_changed_at timestamptz;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS first_approved_by text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS first_approved_at timestamptz;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS first_approved_attempt integer;
