/**
 * US-A14.28 (D344): the shape of a RELEASE, a row of `payment_allocation` that takes one earlier row back.
 *
 * Three additive columns, NULL on every row from before (nothing was ever taken back), and the DDL that names them: it
 * runs after the additive columns (`ADDITIVE_INDEXES` in `store/schema.ts`), because an older book has no such column yet.
 * No stored row can violate either: only a row with the link filled in is asked, and no earlier version wrote one.
 */
export const RELEASE_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'payment_allocation', column: 'releases_allocation_id', ddl: 'releases_allocation_id TEXT REFERENCES payment_allocation(id)' },
  { table: 'payment_allocation', column: 'release_reason', ddl: 'release_reason TEXT' },
  { table: 'payment_allocation', column: 'released_by', ddl: 'released_by TEXT' },
];

/** US-A14.29: why a payment that looks typed twice is right (`duplicateCheck.ts`). NULL when nobody said. */
export const DUPLICATE_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'payment', column: 'duplicate_reason', ddl: 'duplicate_reason TEXT' },
];

export const RELEASE_ADDITIVE_DDL: readonly { name: string; ddl: string }[] = [
  // US-A14.29: the reason stands as given, like `refund_reason`. A trigger of its own, so an older book gets it too.
  {
    name: 'payment_duplicate_reason_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS payment_duplicate_reason_frozen
          BEFORE UPDATE ON payment
          WHEN IFNULL(OLD.duplicate_reason, '') <> IFNULL(NEW.duplicate_reason, '')
          BEGIN SELECT RAISE(ABORT, 'payment_immutable'); END`,
  },
  // A row is taken back ONCE, whatever two processes try at the same moment.
  {
    name: 'payment_allocation_one_release',
    ddl: `CREATE UNIQUE INDEX IF NOT EXISTS payment_allocation_one_release
          ON payment_allocation (releases_allocation_id) WHERE releases_allocation_id IS NOT NULL`,
  },
  // A release mirrors a standing row of the same payment, target and workspace to the Rappen, and nothing takes a release
  // back. Skonto, loss, recovery, fee and our own bank's charge (D342) are zero on both sides: those assignments booked something and are refused.
  {
    name: 'payment_allocation_release_is_a_mirror',
    ddl: `CREATE TRIGGER IF NOT EXISTS payment_allocation_release_is_a_mirror
          BEFORE INSERT ON payment_allocation
          WHEN NEW.releases_allocation_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM payment_allocation o
             WHERE o.id = NEW.releases_allocation_id AND o.releases_allocation_id IS NULL
               AND o.workspace_id = NEW.workspace_id AND o.payment_id = NEW.payment_id
               AND o.target_kind = NEW.target_kind AND o.target_id = NEW.target_id
               AND o.amount_minor = -NEW.amount_minor
               AND o.payment_amount_minor = -NEW.payment_amount_minor
               AND o.base_amount_minor = -NEW.base_amount_minor
               AND IFNULL(o.tax_base_minor, 0) = -IFNULL(NEW.tax_base_minor, 0)
               AND IFNULL(o.tax_amount_minor, 0) = -IFNULL(NEW.tax_amount_minor, 0)
               AND o.skonto_minor = 0 AND o.skonto_vat_minor = 0 AND o.writeoff_minor = 0 AND o.fee_minor = 0 AND o.recovery_minor = 0 AND o.bank_charge_minor = 0
               AND NEW.skonto_minor = 0 AND NEW.skonto_vat_minor = 0 AND NEW.writeoff_minor = 0 AND NEW.fee_minor = 0 AND NEW.recovery_minor = 0 AND NEW.bank_charge_minor = 0)
          BEGIN SELECT RAISE(ABORT, 'payment_allocation_release_not_a_mirror'); END`,
  },
];
