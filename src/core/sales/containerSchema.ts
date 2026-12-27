/**
 * J02 US-J02.10 (row stock-dep): containers with a deposit. A leaf module, joined into the applied schema by
 * `core/store/schema.ts`. Every row carries `workspace_id` (§H-TENANT). How many a customer still has is no column: it is
 * read from the stamped invoice lines, the credit notes against them and what was kept.
 */
export const CONTAINER_SCHEMA_SQL = `
-- An item that is a container. Ended rather than deleted, so an invoice of before stays readable.
CREATE TABLE IF NOT EXISTS container_item (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  item_id        TEXT NOT NULL REFERENCES item(id),
  -- The VAT code that counts when its deposit is kept; null: the act of keeping has to say it.
  kept_tax_code  TEXT,
  created_at     TEXT NOT NULL,
  created_by     TEXT,
  ended_at       TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS container_item_once ON container_item (workspace_id, item_id);

-- What travels in it, and how many stock units one container takes.
CREATE TABLE IF NOT EXISTS container_content (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  container_item_id  TEXT NOT NULL REFERENCES item(id),
  item_id            TEXT NOT NULL REFERENCES item(id),
  qty                INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS container_content_once ON container_content (workspace_id, container_item_id, item_id);
CREATE INDEX IF NOT EXISTS container_content_item ON container_content (workspace_id, item_id);

-- The stamp of an issued invoice line that charged a deposit: written once, with the issue. It counts from then on, never
-- what the item or a setting says later.
CREATE TABLE IF NOT EXISTS container_deposit (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  document_id       TEXT NOT NULL REFERENCES document(id),
  position          INTEGER NOT NULL,
  item_id           TEXT NOT NULL REFERENCES item(id),
  qty               INTEGER NOT NULL,
  unit_minor        INTEGER NOT NULL,
  -- The debt the line booked.
  account_id        TEXT NOT NULL REFERENCES account(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS container_deposit_line ON container_deposit (workspace_id, document_id, position);
CREATE INDEX IF NOT EXISTS container_deposit_item ON container_deposit (workspace_id, item_id);
CREATE TRIGGER IF NOT EXISTS container_deposit_no_update BEFORE UPDATE ON container_deposit
  BEGIN SELECT RAISE(ABORT, 'container_deposit is append-only'); END;

-- Setting containers.follow: how a container stands on an invoice draft. follows: its line keeps the number the goods need, as last
-- written. hand: somebody changed that number. gone: somebody took the line away. No row: nobody decided.
CREATE TABLE IF NOT EXISTS container_follow (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  document_id     TEXT NOT NULL REFERENCES document(id),
  item_id         TEXT NOT NULL REFERENCES item(id),
  line_id         TEXT,
  quantity_milli  INTEGER,
  state           TEXT NOT NULL CHECK (state IN ('follows', 'hand', 'gone'))
);
CREATE UNIQUE INDEX IF NOT EXISTS container_follow_once ON container_follow (workspace_id, document_id, item_id);

-- One act of keeping the deposit of containers that do not come back, and its entry.
CREATE TABLE IF NOT EXISTS container_keep (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  on_day         TEXT NOT NULL,
  entry_id       TEXT NOT NULL REFERENCES journal_entry(id),
  amount_minor   INTEGER NOT NULL,
  tax_minor      INTEGER NOT NULL,
  reason         TEXT,
  created_at     TEXT NOT NULL,
  created_by     TEXT,
  -- Taken back: the entry is reversed and the containers are out again.
  reversal_id    TEXT REFERENCES journal_entry(id),
  taken_back_at  TEXT,
  taken_back_by  TEXT
);
CREATE INDEX IF NOT EXISTS container_keep_entry ON container_keep (workspace_id, entry_id);

CREATE TABLE IF NOT EXISTS container_keep_line (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  keep_id       TEXT NOT NULL REFERENCES container_keep(id),
  deposit_id    TEXT NOT NULL REFERENCES container_deposit(id),
  qty           INTEGER NOT NULL,
  tax_code      TEXT
);
CREATE INDEX IF NOT EXISTS container_keep_line_of ON container_keep_line (workspace_id, keep_id);
CREATE INDEX IF NOT EXISTS container_keep_line_deposit ON container_keep_line (workspace_id, deposit_id);
CREATE TRIGGER IF NOT EXISTS container_keep_line_no_update BEFORE UPDATE ON container_keep_line
  BEGIN SELECT RAISE(ABORT, 'container_keep_line is append-only'); END;
`;
