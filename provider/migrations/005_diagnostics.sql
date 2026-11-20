-- Diagnostics bundles hubs' owners chose to send. A hub cannot be asked for
-- one: the only way a bundle arrives is the owner sending it. Bundles are
-- deleted after 30 days; the records of receiving and reading them stay.

CREATE TABLE diagnostics (
  id          TEXT PRIMARY KEY,
  hub_id      TEXT NOT NULL REFERENCES hubs (id),
  tenant_id   TEXT NOT NULL REFERENCES tenants (id),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_by     TEXT NOT NULL,
  note        TEXT,
  bundle      JSONB NOT NULL,
  size        INTEGER NOT NULL
);

CREATE INDEX diagnostics_tenant ON diagnostics (tenant_id, received_at DESC);
