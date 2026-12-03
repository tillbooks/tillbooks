/**
 * D243, cluster R (Kasse): the cash register table and the slice tables, concatenated onto `SCHEMA_SQL` at the
 * store as one fragment (the A19 / A14 module-owned DDL pattern).
 *
 * `cash_register` is one Kasse: a money account WITHOUT an IBAN (R01 ka-use-register-cash). It is a row of its
 * own rather than a `kind` on A19's `bank_account`, because `bank_account.iban` is NOT NULL and uniquely
 * indexed, and a placeholder IBAN would reach every surface that prints one (the QR bill above all). The two
 * registers meet in one read, `moneyLedgerAccountIds` (`./registers.ts`): the single rule for "which account is
 * money" that the payment resolver, the liquidity tile and the Bankkonten screen share.
 *
 * `kind` `till` is a Kasse at the counter, `safe` the Tresor (R06 ka-multi-safe). `float_minor` is the fixed
 * change float that stays after a close (R06 ka-multi-float). `cost_center_id` ties a Kasse to a Filiale
 * (R06 ka-multi-location). A Kasse is archived, never deleted: its cash book is part of the books (OR 958f).
 *
 * Plain `CREATE ... IF NOT EXISTS` with `workspace_id` on every row (§H-TENANT): new tables change the book's
 * shape and leave its generation where it was (`store/schemaShape.ts`).
 */
import { CASH_BOOK_SCHEMA_SQL } from './book/schema.js';
import { CASH_COUNT_SCHEMA_SQL } from './count/schema.js';
import { CASH_TAKINGS_SCHEMA_SQL } from './takings/schema.js';
import { CASH_POS_SCHEMA_SQL } from './pos/schema.js';
import { CASH_ADMIN_SCHEMA_SQL } from './admin/schema.js';

const CASH_REGISTER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cash_register (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  name              TEXT NOT NULL,
  kind              TEXT NOT NULL DEFAULT 'till' CHECK (kind IN ('till', 'safe')),
  currency          TEXT NOT NULL DEFAULT 'CHF',
  ledger_account_id TEXT NOT NULL REFERENCES account(id),
  cost_center_id    TEXT,
  float_minor       INTEGER NOT NULL DEFAULT 0,
  is_default        INTEGER NOT NULL DEFAULT 0,
  archived          INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  created_by        TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_register_ledger_per_workspace
  ON cash_register (workspace_id, ledger_account_id);
CREATE INDEX IF NOT EXISTS cash_register_by_workspace
  ON cash_register (workspace_id, archived, name);
`;

export const CASH_SCHEMA_SQL = [
  CASH_REGISTER_SCHEMA_SQL,
  CASH_BOOK_SCHEMA_SQL,
  CASH_COUNT_SCHEMA_SQL,
  CASH_TAKINGS_SCHEMA_SQL,
  CASH_POS_SCHEMA_SQL,
  CASH_ADMIN_SCHEMA_SQL,
].join('\n');
