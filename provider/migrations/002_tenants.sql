-- Tenants, their one-time install codes, and the hubs that enrolled with them.

CREATE TABLE tenants (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  accent        TEXT NOT NULL,
  logo          TEXT,
  contact_name  TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  -- What the tenant allows for remote support. Nothing reads it until the
  -- support phases; it exists now so they need no schema change to tenants.
  support       TEXT NOT NULL DEFAULT 'off' CHECK (support IN ('off', 'diagnostics', 'view', 'act')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by    TEXT NOT NULL
);

-- Only the SHA-256 of a code is stored. A code is spent by setting used_at.
CREATE TABLE install_codes (
  code_hash  TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL REFERENCES tenants (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ
);
CREATE INDEX install_codes_tenant ON install_codes (tenant_id);

-- One row per enrolled hub. Only the SHA-256 of its credential is stored.
CREATE TABLE hubs (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenants (id),
  credential_hash TEXT NOT NULL UNIQUE,
  enrolled_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  hub_version     TEXT,
  revoked_at      TIMESTAMPTZ,
  revoked_by      TEXT
);
CREATE INDEX hubs_tenant ON hubs (tenant_id);
