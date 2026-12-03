/**
 * P00 (D229) R1, THE SHOP MODULE'S TABLES. Imported by `src/core/store/schema.ts` in one line, like
 * `SETTLEMENT_SCHEMA_SQL`. Every row carries `workspace_id` and every query of the module names it
 * (§H-TENANT). The module keeps its own rows beside the core item and never writes a core column: name, price,
 * VAT code, account and SKU stay the item's (US-P00.2 boundary). Nothing here posts.
 *
 *  - `shop_channel`: one store connection. `locator` names the Keychain item the host port resolves (never a
 *    secret). The disconnect is logged on the row itself (`disconnected_at`, `disconnected_by`), and the
 *    retention sweep stamps `cache_purged_at` when it has removed the channel's remote cache (§3b T5).
 *    `push_started_at` is set while a push runs, so a disconnect can answer `push_running`.
 *  - `shop_item`: the item's shop row (handle, channels, category, the optional intended shop price) and the
 *    remote cache of the one channel it was pushed to (product id, variant ids, the last pushed digest and
 *    per-field digests, the product's `updatedAt` as last seen, the per-rate collection it joined).
 *  - `shop_item_text`: the SEO title and text per language (and the product text, optional).
 *  - `shop_item_media`: a stored E00 file linked to the item, its role, position and alt text per language,
 *    and the remote file id once pushed.
 *  - `shop_collection`: a rule collection (a saved view on `item`) or one of the module's per-rate VAT
 *    collections (`vat_class`), with its remote id once created in the shop.
 *  - `shop_push_run`: the audit of every push (who, when, why, the preview digest, the counts and the answer).
 *  - `shop_paste_session`: the one-time paste link a person stores the app credentials through (the
 *    `secret_paste_session` precedent, D213); it holds the sha256 of the link token and the minted locator,
 *    never a secret.
 */

export const SHOP_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS shop_channel (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  kind             TEXT NOT NULL,
  store_domain     TEXT NOT NULL,
  locator          TEXT NOT NULL,
  api_version      TEXT NOT NULL,
  status           TEXT NOT NULL,
  status_reason    TEXT,
  store_name       TEXT,
  currency         TEXT,
  taxes_included   INTEGER NOT NULL DEFAULT 1,
  connected_at     TEXT NOT NULL,
  connected_by     TEXT NOT NULL,
  disconnected_at  TEXT,
  disconnected_by  TEXT,
  cache_purged_at  TEXT,
  push_started_at  TEXT
);
CREATE INDEX IF NOT EXISTS shop_channel_by_workspace ON shop_channel (workspace_id, status);

CREATE TABLE IF NOT EXISTS shop_item (
  workspace_id          TEXT NOT NULL REFERENCES workspace(id),
  item_id               TEXT NOT NULL,
  handle                TEXT,
  listed_on             TEXT NOT NULL DEFAULT '[]',
  category              TEXT,
  intended_gross_minor  INTEGER,
  remote_channel_id     TEXT,
  remote_product_id     TEXT,
  remote_variant_ids    TEXT NOT NULL DEFAULT '{}',
  remote_updated_at     TEXT,
  last_pushed_digest    TEXT,
  last_pushed_fields    TEXT NOT NULL DEFAULT '{}',
  vat_collection_id     TEXT,
  published_on          TEXT NOT NULL DEFAULT '[]',
  pushed_file_ids       TEXT NOT NULL DEFAULT '[]',
  updated_at            TEXT NOT NULL,
  PRIMARY KEY (workspace_id, item_id)
);

CREATE TABLE IF NOT EXISTS shop_item_text (
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  item_id       TEXT NOT NULL,
  lang          TEXT NOT NULL,
  seo_title     TEXT,
  seo_text      TEXT,
  body          TEXT,
  PRIMARY KEY (workspace_id, item_id, lang)
);

CREATE TABLE IF NOT EXISTS shop_item_media (
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  item_id         TEXT NOT NULL,
  stored_file_id  TEXT NOT NULL,
  role            TEXT NOT NULL,
  position        INTEGER NOT NULL,
  alt             TEXT NOT NULL DEFAULT '{}',
  remote_file_id  TEXT,
  remote_sha256   TEXT,
  PRIMARY KEY (workspace_id, item_id, stored_file_id)
);

CREATE TABLE IF NOT EXISTS shop_collection (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  title              TEXT NOT NULL DEFAULT '{}',
  handle             TEXT NOT NULL,
  saved_view_id      TEXT,
  vat_class          TEXT,
  remote_channel_id  TEXT,
  remote_id          TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS shop_collection_handle ON shop_collection (workspace_id, handle);

CREATE TABLE IF NOT EXISTS shop_push_run (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  channel_id       TEXT NOT NULL,
  by_actor         TEXT NOT NULL,
  at               TEXT NOT NULL,
  reason           TEXT NOT NULL,
  preview_sha256   TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  status           TEXT NOT NULL,
  counts           TEXT NOT NULL DEFAULT '{}',
  answer           TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS shop_push_run_key ON shop_push_run (workspace_id, idempotency_key);

CREATE TABLE IF NOT EXISTS shop_paste_session (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  token_hash    TEXT NOT NULL,
  store_domain  TEXT NOT NULL,
  locator       TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  used_at       TEXT,
  claimed_at    TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS shop_paste_session_token ON shop_paste_session (token_hash);
`;
