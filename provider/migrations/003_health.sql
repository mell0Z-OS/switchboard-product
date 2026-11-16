-- Site health: what each hub last said, and alerts for hubs that went quiet.
-- A check-in carries a version and two counts. No names, instructions or logs
-- ever reach this database.

ALTER TABLE hubs ADD COLUMN last_checkin TIMESTAMPTZ;
ALTER TABLE hubs ADD COLUMN floor_count INTEGER;
ALTER TABLE hubs ADD COLUMN staff_count INTEGER;

CREATE TABLE alerts (
  id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  hub_id    TEXT NOT NULL REFERENCES hubs (id),
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  kind      TEXT NOT NULL CHECK (kind IN ('quiet')),
  opened_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  -- When the hub was last heard from, at the moment the alert opened.
  last_seen TIMESTAMPTZ
);

-- At most one open alert of a kind per hub.
CREATE UNIQUE INDEX alerts_open ON alerts (hub_id, kind) WHERE closed_at IS NULL;
