-- A tenant can be archived. Its hubs are revoked and its unused codes expire,
-- but the rows stay so the records still make sense. There is no unarchive.

ALTER TABLE tenants ADD COLUMN archived_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN archived_by TEXT;
