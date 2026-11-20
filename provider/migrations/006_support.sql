-- Remote support sessions. A row exists only because a hub's owner granted
-- one; the hub chooses its id, level and end time.

CREATE TABLE support_grants (
  id         TEXT PRIMARY KEY,
  hub_id     TEXT NOT NULL REFERENCES hubs (id),
  tenant_id  TEXT NOT NULL REFERENCES tenants (id),
  level      TEXT NOT NULL CHECK (level IN ('view', 'act')),
  granted_by TEXT NOT NULL,
  opened_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  ended_at   TIMESTAMPTZ,
  end_reason TEXT
);

CREATE INDEX support_grants_tenant ON support_grants (tenant_id, opened_at DESC);
