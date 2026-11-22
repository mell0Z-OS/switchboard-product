-- A boxed hub proves which tenant it belongs to with a ship token, so mail-bot
-- can write to that tenant before the install code is used. Only the hash is
-- stored. One token per tenant: issuing another replaces it.
--
-- letters is what mail-bot sent, or held when no mail server is configured.
-- The body is built from issue codes and counts. It has no device names.

CREATE TABLE ship_tokens (
  token_hash TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL REFERENCES tenants (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by TEXT NOT NULL,
  arrived_at TIMESTAMPTZ
);
CREATE INDEX ship_tokens_tenant ON ship_tokens (tenant_id);

CREATE TABLE letters (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants (id),
  kind        TEXT NOT NULL CHECK (kind IN ('install_progress', 'install_done')),
  fingerprint TEXT NOT NULL,
  to_email    TEXT NOT NULL,
  subject     TEXT NOT NULL,
  body        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  status      TEXT NOT NULL CHECK (status IN ('sent', 'held', 'failed'))
);
CREATE INDEX letters_tenant ON letters (tenant_id, id DESC);
