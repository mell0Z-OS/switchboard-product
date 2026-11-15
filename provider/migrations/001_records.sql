-- Records: an append-only log of everything an operator or the backend does.
-- The database itself refuses UPDATE, DELETE and TRUNCATE on this table, so a
-- bug or a compromised backend process cannot rewrite history through it.

CREATE TABLE records (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor      TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('operator', 'backend', 'hub')),
  action     TEXT NOT NULL,
  target     TEXT,
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX records_action ON records (action, id DESC);

CREATE FUNCTION records_append_only() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'records is append-only';
END
$fn$;

CREATE TRIGGER records_no_change
  BEFORE UPDATE OR DELETE ON records
  FOR EACH ROW EXECUTE FUNCTION records_append_only();

CREATE TRIGGER records_no_truncate
  BEFORE TRUNCATE ON records
  FOR EACH STATEMENT EXECUTE FUNCTION records_append_only();
