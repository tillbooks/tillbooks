/**
 * US-A11.16, the one mailbox a company sends from. No column holds the password or a part of it: `locator` names the
 * entry of the keychain. Both tables stay with this book on this computer: no backup, copy or restore carries them
 * (`OPERATIONAL_TABLES`, `../../data/portability.ts`), so no other book ever sends as this company.
 */
export const MAIL_CONNECTION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mail_connection (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL UNIQUE REFERENCES workspace(id),
  -- How TILL signs in. 'password' is the only way today.
  kind          TEXT NOT NULL,
  address       TEXT NOT NULL,
  from_name     TEXT,
  reply_to      TEXT,
  copy_to_self  INTEGER NOT NULL,
  host          TEXT NOT NULL,
  -- 465 (encrypted from the first byte) or 587 (STARTTLS). There is no unencrypted way, so there is no column for it.
  port          INTEGER NOT NULL,
  username      TEXT NOT NULL,
  locator       TEXT NOT NULL,
  -- Counts every change, so that a test mail proves the mailbox it left from and no later one.
  revision      INTEGER NOT NULL,
  -- JSON: which parts of TILL a person let send through it. Empty: none is connected yet.
  senders       TEXT NOT NULL DEFAULT '[]',
  added_by      TEXT NOT NULL,
  added_at      TEXT NOT NULL,
  -- When the server took a test mail of the mailbox as it stands now. NULL: nothing leaves to anybody.
  proved_at     TEXT
);

CREATE TABLE IF NOT EXISTS mail_connection_change (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  action        TEXT NOT NULL,
  -- JSON of what a person can see of the mailbox, before and after; the password only as «changed».
  before_json   TEXT,
  after_json    TEXT,
  by_actor      TEXT NOT NULL,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_connection_change_ws ON mail_connection_change (workspace_id, at);
`;
