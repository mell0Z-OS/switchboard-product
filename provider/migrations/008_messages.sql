-- Email sent from the console to a tenant's contact, one row per send,
-- whether the mail server took it or not.

CREATE TABLE messages (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants (id),
  to_address  TEXT NOT NULL,
  subject     TEXT NOT NULL,
  body        TEXT NOT NULL,
  sent_by     TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('sent', 'failed')),
  error       TEXT,
  message_id  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX messages_tenant ON messages (tenant_id, created_at DESC);
