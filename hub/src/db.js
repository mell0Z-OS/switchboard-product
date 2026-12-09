// SQLite storage for the hub. One file holds everything a tenant would call
// their business: floors, staff, work orders. Built on node:sqlite, so the hub
// has no dependencies beyond Node 22.
//
// Migrations are a list of SQL strings. The position in the list is the schema
// version (PRAGMA user_version). Append only; never edit a shipped migration.

import { DatabaseSync } from "node:sqlite";

const MIGRATIONS = [
  `
  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;

  -- One row per machine that may check in. The token itself is never stored.
  CREATE TABLE floors (
    id          TEXT PRIMARY KEY,
    token_hash  TEXT NOT NULL UNIQUE,
    created_at  INTEGER NOT NULL,
    revoked_at  INTEGER,
    last_report INTEGER
  ) STRICT;

  -- Latest snapshot of each agent, replaced per machine on every report.
  CREATE TABLE agents (
    id             TEXT PRIMARY KEY,
    machine        TEXT NOT NULL,
    name           TEXT NOT NULL,
    status         TEXT NOT NULL,
    last_seen      INTEGER NOT NULL,
    version        TEXT,
    playground_url TEXT,
    current_task   TEXT,
    logs           TEXT NOT NULL DEFAULT '[]'
  ) STRICT;
  CREATE INDEX agents_machine ON agents (machine);

  -- The command queue and its history. seq is insertion order.
  CREATE TABLE commands (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    id          TEXT NOT NULL UNIQUE,
    machine     TEXT NOT NULL,
    agent_id    TEXT NOT NULL,
    agent_name  TEXT NOT NULL,
    action      TEXT NOT NULL,
    via         TEXT,
    message     TEXT,
    state       TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    acked_at    INTEGER,
    finished_at INTEGER,
    ok          INTEGER,
    output      TEXT
  ) STRICT;
  CREATE INDEX commands_queue ON commands (machine, state, seq);
  `,
  `
  -- People who sign in to the Staff page. Owner and manager are the two roles.
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name  TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('owner', 'manager')),
    password_hash TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    disabled_at   INTEGER
  ) STRICT;

  -- Browser sessions. Only the SHA-256 of the cookie value is stored.
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX sessions_user ON sessions (user_id);

  -- Accounts replace the phase 1 admin token.
  DELETE FROM meta WHERE key = 'admin_token_hash';
  `,
  `
  -- What discovery reports alongside each agent.
  ALTER TABLE agents ADD COLUMN source TEXT NOT NULL DEFAULT 'config';
  ALTER TABLE agents ADD COLUMN detail TEXT;
  ALTER TABLE agents ADD COLUMN assignments TEXT NOT NULL DEFAULT '[]';

  -- What the owner decided about each thing a floor reports: whether it is
  -- staff or equipment, and for staff a name, title and department. A profile
  -- outlives the agent row, which is replaced on every report.
  CREATE TABLE profiles (
    agent_id     TEXT PRIMARY KEY,
    kind         TEXT NOT NULL CHECK (kind IN ('staff', 'equipment', 'ignored')),
    display_name TEXT,
    title        TEXT,
    department   TEXT,
    note         TEXT,
    decided_by   TEXT NOT NULL,
    decided_at   INTEGER NOT NULL
  ) STRICT;
  `,
  `
  -- Which actions a floor can carry out for an agent: a JSON list, or NULL
  -- when the floor did not say (the lab reporter), which means "try anything".
  ALTER TABLE agents ADD COLUMN can TEXT;

  -- Work orders: who sent each command, and the owner's sign-off when the
  -- sender needed one. state gains 'pending' (waiting for sign-off) and
  -- 'declined'. batch ties together the commands of one all-staff memo.
  ALTER TABLE commands ADD COLUMN sent_by TEXT;
  ALTER TABLE commands ADD COLUMN sent_by_name TEXT;
  ALTER TABLE commands ADD COLUMN sent_role TEXT;
  ALTER TABLE commands ADD COLUMN batch TEXT;
  ALTER TABLE commands ADD COLUMN risk TEXT;
  ALTER TABLE commands ADD COLUMN decided_by TEXT;
  ALTER TABLE commands ADD COLUMN decided_at INTEGER;
  `,
  `
  -- Subcontractors: off-site staff the hub reaches through a connector.
  -- secret is the connector's credential (for a Claude routine, its API token).
  CREATE TABLE connectors (
    id               TEXT PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('routine')),
    name             TEXT NOT NULL,
    config           TEXT NOT NULL DEFAULT '{}',
    secret           TEXT NOT NULL,
    created_at       INTEGER NOT NULL,
    last_fired_at    INTEGER,
    last_session_url TEXT,
    last_error       TEXT
  ) STRICT;
  `,
  `
  -- One-time codes for adding a floor from the Staff page.
  CREATE TABLE floor_codes (
    code_hash  TEXT PRIMARY KEY,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER,
    floor_id   TEXT
  ) STRICT;
  `,
  `
  -- Diagnostics bundles the owner has sent to the provider: the hub's own
  -- record of what left the site, and when, and who sent it.
  CREATE TABLE diagnostics_sent (
    remote_id TEXT NOT NULL,
    sent_at   INTEGER NOT NULL,
    sent_by   TEXT NOT NULL,
    note      TEXT,
    size      INTEGER NOT NULL
  ) STRICT;
  `,
  `
  -- Remote support the owner granted, and everything support did under it.
  CREATE TABLE support_grants (
    id         TEXT PRIMARY KEY,
    level      TEXT NOT NULL CHECK (level IN ('view', 'act')),
    granted_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ended_at   INTEGER,
    ended_by   TEXT,
    end_reason TEXT
  ) STRICT;
  CREATE TABLE support_log (
    grant_id TEXT NOT NULL,
    at       INTEGER NOT NULL,
    operator TEXT NOT NULL,
    method   TEXT NOT NULL,
    path     TEXT NOT NULL,
    status   INTEGER NOT NULL
  ) STRICT;
  `,
  `
  -- When a timer starts an agent: its next and last run, as JSON.
  ALTER TABLE agents ADD COLUMN schedule TEXT;
  `,
  `
  -- Action proposals: changes staff want made but may not make themselves,
  -- written as files on a floor. The floor keeps this table in step with its
  -- proposals folder; the owner's decision goes back to the floor as a file.
  CREATE TABLE proposals (
    machine       TEXT NOT NULL,
    file          TEXT NOT NULL,
    sha           TEXT NOT NULL,
    title         TEXT NOT NULL,
    author        TEXT,
    body          TEXT NOT NULL,
    status        TEXT,
    updated_at    INTEGER NOT NULL,
    decision      TEXT CHECK (decision IN ('approved', 'declined')),
    decision_note TEXT,
    decided_by    TEXT,
    decided_name  TEXT,
    decided_at    INTEGER,
    PRIMARY KEY (machine, file)
  ) STRICT;
  `,
  `
  -- The decision ledger: every decision about staff work, append only. A
  -- proposal or work order can leave its own table (the file is deleted, the
  -- order is trimmed); its ledger lines stay. sha is the SHA-256 of the
  -- proposal text the line was about. On proposals, body_sha is that hash for
  -- the current text (the floor's sha also covers the status note) and
  -- decided_sha for the text the owner decided on, so a proposal rewritten
  -- after its decision shows up.
  CREATE TABLE ledger (
    seq      INTEGER PRIMARY KEY AUTOINCREMENT,
    at       INTEGER NOT NULL,
    kind     TEXT NOT NULL CHECK (kind IN ('proposal', 'order')),
    event    TEXT NOT NULL,
    subject  TEXT NOT NULL,
    title    TEXT NOT NULL,
    staff    TEXT,
    machine  TEXT,
    by       TEXT,
    by_name  TEXT,
    note     TEXT,
    sha      TEXT
  ) STRICT;
  CREATE INDEX ledger_staff ON ledger (staff, seq);
  ALTER TABLE proposals ADD COLUMN body_sha TEXT;
  ALTER TABLE proposals ADD COLUMN decided_sha TEXT;
  ALTER TABLE proposals ADD COLUMN risk TEXT;
  `,
  `
  -- The Conversation tab. A work order can now be a turn in a conversation
  -- (conversation: message, fresh or followup; from_lead the message that
  -- produced it) and records how its run really ended: ended_at and end_note
  -- ('answered', 'ended without an answer', 'no answer after 2 hours').
  -- stopped_at is the first time the agent was seen stopped after the order
  -- started; seen_running that it was seen running at all. agents.answers
  -- is 1 when the member of staff's floor reports answers (an answers folder
  -- and a direct hook), else 0.
  ALTER TABLE commands ADD COLUMN conversation TEXT;
  ALTER TABLE commands ADD COLUMN from_lead TEXT;
  ALTER TABLE commands ADD COLUMN ended_at INTEGER;
  ALTER TABLE commands ADD COLUMN end_note TEXT;
  ALTER TABLE commands ADD COLUMN stopped_at INTEGER;
  ALTER TABLE commands ADD COLUMN seen_running INTEGER;
  ALTER TABLE agents ADD COLUMN answers INTEGER NOT NULL DEFAULT 0;
  -- Work orders finished before this hub tracked run ends are ended as of
  -- when they finished, with no note and no ledger line: otherwise the first
  -- report after the upgrade would end them all at once as if new.
  UPDATE commands SET ended_at = COALESCE(finished_at, acked_at, created_at)
    WHERE state NOT IN ('queued', 'acked', 'pending');

  -- The conversation itself, append only. kind is message, reply, order,
  -- result, followup, divider or refusal. state is for a message: waiting,
  -- sent, held, answered, failed or not sent.
  CREATE TABLE conversation (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    id         TEXT UNIQUE NOT NULL,
    at         INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    who        TEXT NOT NULL,
    who_name   TEXT,
    text       TEXT,
    command_id TEXT,
    parent     TEXT,
    state      TEXT
  ) STRICT;

  -- Reports staff write as files on a floor, kept in step with its folder.
  CREATE TABLE reports (
    machine    TEXT NOT NULL,
    staff      TEXT NOT NULL,
    file       TEXT NOT NULL,
    title      TEXT,
    mtime      INTEGER,
    sha        TEXT,
    text       TEXT,
    first_seen INTEGER,
    PRIMARY KEY (machine, staff, file)
  ) STRICT;

  -- What a run answered, by work order.
  CREATE TABLE answers (
    command_id TEXT PRIMARY KEY,
    at         INTEGER NOT NULL,
    text       TEXT NOT NULL
  ) STRICT;

  -- Outbox files the hub has already handled, and what came of each.
  CREATE TABLE outbox_seen (
    machine TEXT NOT NULL,
    file    TEXT NOT NULL,
    at      INTEGER,
    result  TEXT,
    reason  TEXT,
    PRIMARY KEY (machine, file)
  ) STRICT;
  `,
  `
  -- A line's note: the lead's "why" on an order, the reason on a refusal,
  -- why a message was not sent. An outbox file is the same file only with the
  -- same mtime (the floor's clock): a name can be reused once renamed.
  ALTER TABLE conversation ADD COLUMN note TEXT;
  ALTER TABLE outbox_seen ADD COLUMN mtime INTEGER;
  -- A line's children (the orders, refusals and follow-up of a message) are
  -- looked up on every pump.
  CREATE INDEX conversation_parent ON conversation (parent, kind);
  -- 1 on an order the hub could not tie to one of the lead's replies (more
  -- than one could have written it); such an order always waits for sign-off.
  ALTER TABLE conversation ADD COLUMN unsure INTEGER;
  `,
  `
  -- An agent's face: the name of an emblem from the house set (hub/public/
  -- face.js), or NULL for the one generated from the agent's id. The screens
  -- and the pages draw the same icon from it.
  ALTER TABLE profiles ADD COLUMN face TEXT;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function openDb(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

// Brings db up to `upTo` (default: this hub's version). Tests stop early to
// build an older hub's database.
export function migrate(db, upTo = MIGRATIONS.length) {
  const { user_version: have } = db.prepare("PRAGMA user_version").get();
  if (have > MIGRATIONS.length) {
    throw new Error(`database schema v${have} is newer than this hub (v${MIGRATIONS.length})`);
  }
  for (let v = have; v < upTo; v++) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

// Run fn inside one write transaction. node:sqlite is synchronous, so fn is too.
// A tx inside another joins it: the outer one commits or rolls back the lot.
const open = new WeakSet();
export function tx(db, fn) {
  if (open.has(db)) return fn();
  db.exec("BEGIN IMMEDIATE");
  open.add(db);
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    open.delete(db);
  }
}
