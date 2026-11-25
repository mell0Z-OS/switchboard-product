-- Releases of the switchboard package, and which channel each tenant follows.
--
-- A release moves Not released -> Pilot -> Stable, and can be pulled back at
-- any point. Stable rolls out to a percentage of hubs first; only the newest
-- stable release has a percentage below 100 in effect.

CREATE TABLE releases (
  version        TEXT NOT NULL,
  architecture   TEXT NOT NULL,
  filename       TEXT NOT NULL,
  sha256         TEXT NOT NULL,
  size           BIGINT NOT NULL,
  control        TEXT NOT NULL,
  added_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  added_by       TEXT NOT NULL,
  pilot_at       TIMESTAMPTZ,
  pilot_by       TEXT,
  stable_at      TIMESTAMPTZ,
  stable_by      TEXT,
  stable_percent INTEGER CHECK (stable_percent BETWEEN 1 AND 100),
  pulled_at      TIMESTAMPTZ,
  pulled_by      TEXT,
  pull_reason    TEXT,
  PRIMARY KEY (version, architecture)
);

ALTER TABLE tenants ADD COLUMN channel TEXT NOT NULL DEFAULT 'stable' CHECK (channel IN ('pilot', 'stable'));
