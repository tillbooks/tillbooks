/**
 * The A03 audit-log vocabulary: every `entityKind` and `action` the engine can stamp into the chain.
 *
 * This MIRRORS the engine the same way `lib/client.ts` mirrors the REST types: the browser bundle
 * never imports engine code, so the vocabulary is re-declared here rather than imported. The mirror
 * is not trusted to stay honest by convention. `audit-vocabulary.test.ts` scans the engine source for
 * audit emissions and fails if this list drifts, and asserts every entry below has a de-CH and an en
 * translation. Between the two, a raw `audit.action.*` key can no longer reach a user.
 *
 * Emitters, as of the scan:
 *   `workspace` / `create`                 src/core/setup/workspace.ts
 *   `entry`     / `post|reverse|close`     src/core/ledger/postEntry.ts (via `auditAction`)
 *   `period_lock` / `lock|unlock`          src/core/ledger/periods.ts, src/core/ledger/yearClose.ts
 *   `exchange_rate` / `record`             src/core/fx/rates.ts
 *   `fx_method_election` / `elect`         src/core/fx/method.ts
 *   `payment` / `post|allocate|reverse`    src/core/payments/payment.ts
 *   `bank_account` / `create|update|archive`  src/core/banking/bankAccounts.ts
 *   `saldo_declaration_election` / `elect`  src/core/vat/saldoDeclaration.ts
 *
 * §H-FX added the fifth emitter: a recorded rate is a statutory input to every foreign-currency
 * posting, so the chain stamps who entered which rate and when. Without the entry below the Objekt
 * column rendered a raw `audit.entityKind.exchange_rate` at a user, and the filter dropdown offered
 * no way to isolate the rate history at all.
 *
 * The §H-FX method lock and the A14 payments engine added the next two, and they are worth naming
 * precisely because a near-miss label would be worse than the raw token:
 *   - `elect` is MWSTV Art. 45 Abs. 5: the workspace picks the conversion basis (Tageskurs,
 *     Monatsmittelkurs or the Art. 45 Abs. 4 group rate) that governs a whole Steuerperiode. It
 *     chooses a rule, it does not record a rate. `record` on `exchange_rate` is the rate.
 *   - `allocate` assigns money that ALREADY landed (and was already booked by `post`) to open
 *     documents. It posts no journal entry at all, so the label must not read like a payment.
 *
 * A19 added the bank-account emitter, and its two new actions need the same care:
 *   - `update` changes master data on the account (name, IBAN, currency, the ledger account it
 *     books to). It touches no posting, so "Geändert" and not "Gebucht" or "Erfasst".
 *   - `archive` retires an account and is never a DELETE: `bank_txn` and `reconciliation_match`
 *     keep a durable reference to the row. "Archiviert" matches how VatSettings already words a
 *     retired code, and it must not read as `lock`, which names a period lock and is reversible.
 *
 * F11 added `saldo_declaration_election`, the MWSTV Art. 88 Abs. 6 choice to declare the whole
 * taxable turnover at the highest approved Saldosteuersatz instead of splitting it per activity
 * (Abs. 1). It reuses `elect`, because it is the same shape of decision as the Art. 45 Abs. 5 FX
 * election: one absolute value governing one Steuerperiode. The row is UPSERTed one per
 * Steuerperiode, so the audit trail is the ONLY evidence that a withdrawn year was ever elected.
 *
 * Its label is the one place a near miss would do real damage, so the obvious word is refused:
 *   - NOT "Abrechnungsart". That is the Sachüberschrift of MWSTG Art. 39 and names the
 *     vereinbart/vereinnahmt choice, which VatSettings already labels "Abrechnungsart" and Setup
 *     "MWST-Abrechnungsart". Two concepts under one word in the Objektart dropdown is worse than
 *     the raw token, which at least looks broken.
 *   - NOT "Abrechnungsmethode" either: MWSTG Art. 36 gives that heading to effektiv versus Saldo,
 *     the choice that decides whether this election can exist at all.
 *   - "Saldo-Deklarationsbasis" names the OBJECT and not the act, the way `fx_method_election`
 *     reads "Umrechnungsmethode" and not "Methodenwahl", and the "Saldo" qualifier is what keeps
 *     "Basis" from being read as the ist/soll one.
 *
 * A24 added the two access emitters, `workspace_member` and `role_def`, and this is the first time
 * the audit trail carries something that is not about money at all. It has to: OR bookkeeping
 * responsibility rests with defined persons, so a role change is exactly the kind of act the chain
 * exists to make attributable, and revDSG least-privilege is unauditable if nobody can see when a
 * mandate widened. Four new actions, three of which needed a decision rather than a word:
 *   - `claim_owner` is the ONE moment a workspace stops being ungated. It is stamped when the first
 *     invite seats its caller as owner, and it is deliberately not `create`: `create` on a
 *     `workspace` is minting the books, this is somebody taking charge of books that already exist.
 *     It should be legible years later as the row that explains why everything before it was open.
 *   - `invite` and not `create`: nothing is granted yet. A pending member holds no capability until
 *     the invite is redeemed, and a label reading "Erstellt" would suggest access already exists.
 *   - `set_role` and not `update`: `update` is a master-data edit (an account renamed, an IBAN
 *     corrected). Moving somebody from Nur lesen to Buchhaltung is the single most consequential row
 *     in this table, and it must not read like a typo correction.
 *   - `revoke` and not `archive`: `archive` is reversible and preserves the row for reference, which
 *     is what `archive_role` does. Revoking a membership DELETES the grant, and the difference is
 *     the whole point of the two verbs.
 */

/** Every object kind the audit log can name. Drives the filter dropdown and the Objekt column. */
export const AUDIT_ENTITY_KINDS = [
  'workspace',
  'entry',
  'payment',
  'period_lock',
  'exchange_rate',
  'closing_step',
  'year_close_exception',
  'fx_method_election',
  // A22 FX revaluation. The run row is the audit record of a period-end OR 960a revaluation: it
  // stamps `post` (the word every money-path booking uses) when the closing-rate gain/loss is posted
  // and its next-period reversal linked. Its own object kind and not `entry`, because it names the
  // revaluation RUN a human confirmed, not the individual journal entry the run produced.
  'fx_revaluation',
  // A38 MWST-Saldierung (D129 leg 2). The settlement row is the audit record of a filed period's
  // VAT balances moving to 2201: it stamps `post` when the transfer books inside the filed period
  // and `reverse` when its Storno does. Its own object kind and not `entry`, because it names the
  // settled PERIOD a human confirmed, not the journal entry the settlement produced.
  'vat_settlement',
  // A07 r-due-extend (12.12.2026): an ESTV extension of a period's filing date recorded (`update`) or taken away
  // (`archive`), with its reason in the row. Its own object kind: it names the period's deadline, not a posting.
  'vat_due_extension',
  'vat_box_entry',
  'vat_method_correction',
  'vat_filing_rhythm',
  'vat_reversal_statement',
  'vat_return_kept',
  'vat_paid_mark',
  'vat_no_code_statement',
  'bank_account',
  'saldo_declaration_election',
  'workspace_member',
  'role_def',
  // C00 contacts/CRM. The second non-money emitter after A24's two, and it is here for the revDSG
  // reason rather than an accounting one: a merge consolidates a client's whole history onto one row
  // and an anonymise erases personal data for good, so both have to be attributable to a person and
  // a moment years later. Neither touches the journal.
  'contact',
  // A17 vendor bills, the creditor half of the money path. It emits `create` on the draft, `post` on
  // the booking, `update` on a receipt reference and `reverse` on a void, so it needs no new ACTION,
  // only the object kind. `vendor_bill` and not `bill`: it is the engine's own entity kind, and the
  // filter has to send the value the engine stores.
  'vendor_bill',
  // E00 file management, and the third non-money emitter. Only the two consequential verbs stamp the
  // chain, the same split A09/C00 use: filing, tagging and superseding are silent CRUD, while erasing
  // a business record and moving a statutory retention deadline are exactly the acts that have to be
  // attributable to a person and a moment ten years later.
  'stored_file',
  // G22 checklists (D127). A run is a governance object over the MWST period: starting it, completing
  // or skipping an item, reopening one and abandoning the run are attributable acts (who stood behind
  // "eingereicht", and when), so the run stamps the chain although it posts nothing.
  'checklist_run',
  // G22, the steps a company adds to its lists; A11 US-A11.16, the mailbox a company sends from.
  'checklist_own_step',
  'mail_connection',
  // G01/F5. The one emitter that is a MIGRATION rather than a verb: generation 6 disables a stored
  // rule whose action the denylist has since denied, and that act has to be attributable ("the
  // system, on upgrade, at this moment") or a workspace finds a rule switched off with no trace of
  // by whom. Ordinary rule CRUD stays silent, exactly as A09's contact CRUD does.
  'automation_rule',
  // A timed rule the clock could not start (`automation_tick_refusal`), seen by a person.
  'automation_tick_refusal',
  // A21 QR matching. The queue row IS the audit record of which credit settled which invoice
  // (spec §6b fixed), so its three decision moments stamp the chain: recording a credit
  // (`record`, the word `exchange_rate` already uses for the same shape of act), applying a match
  // and overriding one (their own words below), and flipping the auto-apply dial, the one flip
  // that decides whether money may move unattended.
  'reconciliation_match',
  // A20 camt reconciliation. Two new object kinds: `bank_statement` for the imported file itself
  // (its own `import` row, spec §0 note 7's dedupe fact made attributable), `bank_txn` for the
  // decision on one imported entry (`confirm`/`book` below). Neither is `reconciliation_match`: a
  // camt entry that names a CREDIT never gets a row here at all, it becomes an A21 queue row and
  // stamps THAT chain instead (spec §0 note 2, A20 mints no second matching machine).
  'bank_statement',
  // A36 §4.7 (D150): a person confirms that a chained statement gap holds nothing (`confirm`), or
  // withdraws it (`revoke`). "Auszugslücke" names the object, the gap between two statements.
  'bank_statement_gap',
  'bank_txn',
  // A41.3: a receipt assignment (`beleg_assign` / `beleg_consume` / `beleg_release`), and the redacted
  // holder marker a seat without the receipt read right sees in its place (I-E). Neither is a booking.
  'beleg_assignment',
  // D209: a Vorschlag (drafted agent action). Only an approval on the owner's word stamps the chain: a person's
  // click is the person's own act, the owner's word is an act the agent records on their behalf.
  'agent_action',
  'receipt_held',
  // A18 creditor payments. `creditor_bank_profile` is the vendor IBAN A17 never captured (a payment
  // destination, D65 leg f), so every write to it is attributable, the same reasoning A19's
  // `bank_account` emitter already carries for the workspace's own accounts. `payment_batch` stamps
  // `create` on the draft and `update` on generating the pain.001 and on marking it paid: no new
  // ACTION word, only the two object kinds.
  'creditor_bank_profile',
  'payment_batch',
  // A25 review. A review event is the fiduciary's attributable act on one posting: who queried,
  // who flagged, who signed off, and when. The ledger row itself never moves (the sidecar boundary),
  // so this chain entry is the ONLY place the sign-off is evidenced, which is exactly what the
  // audit trail is for. "Prüfvermerk" names the OBJECT (the review note), not the act.
  'entry_review',
  // B00 projects. The one emitter is the REOPEN of a closed project (US-B00.5): every ordinary
  // transition is visible on the row itself, but "who put a closed project back in play, and when"
  // has to be attributable after the row has long since moved on, which is exactly what the chain
  // is for. Ordinary project CRUD stays silent, the A09/C00 split.
  'project',
  // E03 tasks. The fourth non-money emitter, and its four stamped moments are the operational
  // lifecycle a workspace may later have to reconstruct ("who cancelled the MWST preparation duty,
  // and when"): create, edit/reopen, complete, cancel. Snooze stays silent, the A09 CRUD reasoning:
  // hiding a reminder for three days moves no obligation.
  'task',
  // E02 HR-lite. Three attributable object kinds: an `employee` (create/edit of a personnel record),
  // an `absence` (recorded, cancelled), and an `expense_claim` (the money-path lifecycle: create,
  // submit, approve, reject, reimburse, and reverse_reimbursement when the reimbursement payment is
  // reversed). "Who approved this Spesen, and when" has to be attributable long after the claim row
  // has moved on, which is exactly what the chain is for.
  'employee',
  'absence',
  'expense_claim',
  // E01 e-signature. The signature request is the attributable object of a legal act: who sent a
  // document out for signature, who signed, who withdrew it and when a request lapsed all have to be
  // reconstructable long after the row moved on, which is exactly what the chain is for. Ordinary
  // draft edits stay silent, the A09/C00 CRUD split.
  'sign_request',
  // F02 customer portal. A portal grant is the attributable object of a revDSG access decision: who
  // opened a customer's portal access (`create`), handed the link over (`send`), revoked it
  // (`revoke`), and every token resolve (`view`) or denial (`deny`) and every portal quote acceptance
  // (`accept`) all have to be reconstructable long after the row moved on, which is exactly what the
  // access trail is for.
  'portal_grant',
  // F03 vendor portal. A remittance advice is the attributable object of a supplier-facing act: who
  // filed a Zahlungsavis for a payment, and when, has to be reconstructable long after the row moved
  // on. The one stamped action is `create` (an advice is an immutable snapshot; a correction is a new
  // superseding advice, itself a `create`), so no new ACTION word, only the object kind.
  'remittance_advice',
  // A15 Mahnwesen (D161.3). A proposed Mahnlauf that is discarded leaves the books untouched, and its
  // rows are removed, so the `discard` row is the one trace that the proposal existed and who threw
  // it away.
  'dunning_run',
  'dunning_item',
  // F01 report builder. A retained run is filed into E00 through `linkFile({ entityKind:
  // 'report_run', entityId })`, so the run is a linkable/attributable object the emission scan sees.
  // F01 itself posts nothing (P3): the consequential stamp on a filed run is `stored_file`'s, the
  // `stored_file` precedent one kind over, and the run's own vocabulary exists so the filter dropdown
  // and the entry column render a word rather than the raw `report_run` key.
  'report_run',
  // G02 plugins. An installed plugin is the attributable object of two auditable acts: a version
  // supersede (`update`, the manifest replaced in place by a newer version) and an uninstall
  // (`delete`, the row removed for good). Both are recorded in the append-only chain BEFORE the row
  // changes, so what a third-party extension was, and when it was superseded or removed, stays
  // reconstructable long after the manifest table moved on. No new ACTION word, only the object kind.
  'plugin',
  // A31 document capture. A capture queue row is the attributable object of four auditable acts:
  // `intake` (a document entered the queue), `extract` (its fields were re-run or corrected),
  // `commit` (it became an A17/E02 draft) and `discard`. Each is recorded in the append-only chain,
  // so who moved a Beleg through the queue, and when, stays reconstructable. A31 posts nothing (P3);
  // the money-path stamp is A17's/E02's when the committed draft is later posted.
  'capture',
  // A34 payroll hand-off. The engine emits `entityKind:'payroll_handoff'` on `export` (the artifact
  // was produced), on `post` (a wage journal reached the ledger) and on `reverse` (D171: the wage
  // journal's owned mirror was posted; `reverse` is already a word below), so the kind is named here and in
  // both locales, or the AuditPanel renders the raw key and `audit-vocabulary.test.ts` reddens.
  'payroll_handoff',
  // D173 (owner Q8): a supplementary wage journal (posted next to the month's standing one, with a
  // reason kept in the entry description) stamps its own `post` row under this kind.
  'payroll_supplementary',
  // Q01 (D242): the gated wage file (`upload`), a payroll settlement (`post`), and the person a Quellensteuer
  // correction concerns (`post`, the person named in the chain only).
  'payroll_wage_file',
  'payroll_settlement',
  'payroll_qst_correction_employee',
  // Q03 (D242): a payroll accrual (`post`).
  'payroll_accrual',
  // Q02, Q04, Q05 (D242): the payroll records that stamp the audit chain.
  'payroll_bexio_import',
  'payroll_column_mapping',
  'payroll_payout_profile',
  'payroll_garnishment',
  'payroll_net_pay_run',
  // Lohn L1c (D281): a net-pay claim kept open, its moves (settled, written off) and a claim-only run.
  'payroll_net_claim',
  'payroll_net_claim_move',
  'payroll_net_claim_run',
  // D281 loh-run-release: a net-pay run prepared under payroll.run_release_by_other, released by another person.
  'payroll_net_pay_request',
  // D284: who approved or rejected an order (`po_approve`), and who approved a stocktake difference (a person's act).
  'purchase_order',
  'cycle_count_line',
  // J02: a request for goods, a movement that repeats, an item that is a container, a deposit that is kept.
  'stock_request',
  'stock_repeat',
  'container',
  'container_keep',
  // D285 ks-archive-check: a cost centre archived onto a replacement, its standing references moved along.
  'cost_center',
  // D330: a ledger account, stamped when a person decides whether the closing values its foreign money.
  'account',
  'payroll_pay_date_override',
  // Lohn L4: a run that sets an amount off without the limit, and an advance over the limit, each with its reason.
  'payroll_offset_unlimited',
  'payroll_advance_limit_override',
  'payroll_net_pay_supplementary',
  'payroll_advance',
  'payroll_profile',
  'payroll_ahv_declared',
  'payroll_slip',
  // D173 (owner Q14): every non-regular wage journal stamps a `post` row whose kind names the run.
  'payroll_run_bonus',
  'payroll_run_thirteenth',
  'payroll_run_correction',
  // H02 asset acquisition. The sub-ledger transaction is the attributable object of a capitalisation:
  // the engine stamps `post` when an acquisition or additional-capitalisation writes its
  // asset_transaction row alongside the balanced A02 journal. The GL entry keeps its own `entry` row
  // (A02); this kind exists so "who capitalised this asset, and when" is legible on the register's
  // own object, and so the AuditPanel renders a word rather than the raw `asset_transaction` key.
  'asset_transaction',
  'asset_depreciation_run',
  // I02 goods receipt. The receipt document is the attributable object of the physical entry of goods:
  // the engine stamps `create`, `update` (a draft line edit), `post`, `approve` / `reject` (the
  // inspection decisions), `reverse`, `cancel` and `flag` (an accepted over-delivery, A25's word:
  // nothing is undone, the receipt is merely marked as carrying a discrepancy) on it. NO new ACTION
  // word is needed, and that is deliberate: every one of those already means here exactly what it
  // means everywhere else, and minting `received` / `accepted` synonyms would split the vocabulary
  // for no gain. The stock
  // movements the post writes are J02's own append-only rows; this kind is what makes "who received
  // these goods, and when" legible on the receipt itself.
  'goods_receipt',
  // I05 landed costs. The voucher is the attributable object of a capitalisation decision: the
  // engine stamps `create` on the draft, `post` when the freight/duty/handling amounts flow into
  // the inventory value with their balanced entry, and `reverse` on the undo. No new ACTION word.
  // The engine emits the kind through a const (`SOURCE_DOC_TYPE` in src/core/procurement/
  // landed_cost.ts), the one indirected kind among the literal emitters; the guard resolves that
  // indirection since the K-6 hardening, so removing this entry reddens the suite by name.
  'landed_cost_voucher',
  // D03 sales (D235): the delivery note, the sales order and the item master each stamp their own
  // lifecycle words; the kinds exist so the AuditPanel renders a word and not the raw key.
  'delivery_note',
  'sales_order',
  'item',
  // D236 Einkauf (A55 supplier returns). The return is the attributable object of goods sent back to a supplier: the
  // engine stamps `create`, `update` (a draft edit), `send`, `cancel`, `reverse`, `record` (a credit linked) and
  // `close` on it; the bonus agreement gets `create` and `update`. No new ACTION word.
  'supplier_return',
  'supplier_bonus_agreement',
  // D352: the minimum order value of a supplier; set and changed is `update`, taken away `delete`.
  'supplier_order_minimum',
  // H08 maintenance log. The log is the attributable object of a service event: the engine stamps
  // `create`, `update` and `cancel` on it. It posts NOTHING (the captured cost is descriptive TCO
  // metadata), so no `post` word is emitted; this kind exists so the AuditPanel renders a word rather
  // than the raw `asset_maintenance_log` key and "who logged this maintenance, and when" stays legible.
  'asset_maintenance_log',
  // J04 cycle count / stocktake. The session is the attributable object of a Bestandesnachweis: the
  // engine stamps `create` (a stocktake was opened at a freeze date), `commit` (its variances were
  // posted as OP13 movements, the money-path moment OR 958c Abs. 2 rests on) and `cancel`. It posts
  // no journal itself (the quantity movements are J02's append-only rows), so no `post` word; this
  // kind exists so "who committed this Inventur, and when" stays legible on the session's own object.
  'cycle_count_session',
  // D334: a stock valuation left as a draft is discarded, and a count of the simple stocktake (D01) cancelled, by name.
  'inventory_valuation_run',
  'stocktake',
  // J05 inventory adjustments & reasons. Two attributable objects: the reason code (the engine stamps
  // `create`, `update`, `archive` as its catalog is managed) and the adjustment record (the engine
  // stamps `create` on a manual adjustment and `reverse` on its linked reversal). Neither posts a
  // journal itself (the quantity movements are J02's append-only rows), so no `post` word; these kinds
  // exist so "who wrote this shrinkage off, and when" and "who changed this reason code" stay legible.
  'inventory_reason_code',
  'inventory_adjustment',
  // G18 cutover. The migration plan is the attributable object of the go-live acts: the R5 documents
  // commit-arm links a retained Beleg to the plan (a `stored_file` link stamps the plan), and the
  // go-live freeze and the plan close are the same shape of attributable moment. Its own object kind
  // so "who ran this Übernahme, and when" stays legible on the plan itself, and so the AuditPanel
  // renders a word rather than the raw `migration_plan` key.
  'migration_plan',
  // D204 (A03 §11): a waived migration control and an implementation task's status change name who and when.
  'migration_control',
  'implementation_task',
  // M02: the §I sync publish dial. Not a data record and not a ledger effect: a workspace-level egress
  // posture whose enable/disable an owner and an auditor both need to see in the trail.
  'sync',
  // A38, Abgrenzungen und Rückstellungen. Two money-path emitters: an accrual stamps `create`,
  // `post` (the pair), `reverse` (the Storno pair) and `discard`; a provision stamps the same plus
  // `release`. Their own object kinds and not `entry`, for the A22 reason: they name the Abgrenzung
  // or Rückstellung a human described, not the individual journal entries it produced.
  'accrual',
  'provision',
  // D172, the workspace settings registry: a change of one setting stamps `update` (set or reset; the
  // setting's own history table holds which, the old and new value and the reason).
  'workspace_setting',
  // G04 §0d: a backup or export taken off the list; its row is gone, so the audit is what is left of it.
  'backup',
  // N02 R1 (receipt uniqueness, `src/core/files/receiptGuard.ts`): a person confirmed a SECOND booking of
  // a receipt that already evidenced a live booking, with the required reason (`confirm`). The row names
  // the holders it met; the booking itself carries its own stamp.
  'receipt_override',
  // N00, the Hausbuch: a house note stamps `create`, `update`, `archive` and `unarchive` (a restore); the
  // note's own history table holds the old and new text and scope.
  'hausbuch_note',
  // N04, the autopilot: a per-rule autobook grant (granted, suspended, revoked) and a Vorlage schedule.
  'rule_autobook_grant',
  'restored_agent_power',
  'vorlage_schedule',
  // D185, the settlement socket: a source's booking template stamps `create` and `update`; its own
  // history table holds the old and new template.
  'settlement_template',
  // A42, the board everyone starts with: a new start stamps `create`; the table keeps every start, append-only.
  'turnover_start',
  // D198, the settlement feed: a source (its address, from-date and token locator) stamps `create` and `update`.
  'settlement_source',
  // D198 stateless check S5: a person's test answer for a settlement event stamps `create`.
  'settlement_test_resolution',
  // D198 owner answer (12.11.2026): a person's override of a settlement event stamps `create`.
  'settlement_event_override',
  'settlement_event_inclusion',
  // A42 section 19: which payout a bank line took, and «Keine Auszahlung».
  'settlement_payout_line',
  // A43 §2, the table door: a source's table mapping stamps `create` and `update`, and `confirm_id_change` when
  // a person confirmed a changed id derivation while events were booked; its own history table holds old and new.
  'settlement_table_mapping',
  // D218, the UI pilot: a person's account change on a payout part booked from its bank line stamps `create`.
  'settlement_payout_leg_override',
  'settlement_payout_rule',
  // A43 §2a to §2c: what a person said about a source (`settlement_source_statement`) and about one sale that carries an
  // invoice's number (`settlement_sale_answer`) stamp `create`.
  'settlement_source_statement',
  'settlement_sale_answer',
  // D00 S5a/S6: one bulk act on the catalog (a bulk set, archive, revert, agent upsert or import) stamps `update`,
  // `archive`, `reverse`, `apply` or `import`; the act row holds every item's before and after value.
  'item_bulk_act',
  // D00 S4a: a write of a set's component list stamps `update` against the set item; the rows hold the list.
  'item_component',
  // D299: the audited site-block override (a receipt, transfer, count or delivery into or from a blocked warehouse);
  // the row in item_block_override holds the reason.
  'item_block_override',
  // D03 orders: a total agreed with a customer and called off in parts, the items offered instead of another, and the
  // days a customer needs on the goods (stamped against the contact).
  'sales_agreement',
  'item_substitute',
  'customer_days_left',
  // A document raised for an archived contact on a stated reason stamps `contact_archived_override` against it.
  'document',
  // D235 critic m2: an issued invoice line, a shipping or packing part whose price carries an exact split's rounding.
  'document_line',
  // A bank line booked to a contact as an Anzahlung: the revDSG erasure that goes ahead anyway stamps its decision.
  'bank_line_decision',
  // D234 W0 (B04 US-B04.11): a Mandat whose changed terms were applied to a period still waiting to be billed.
  'retainer',
  // D234 W2 (A12 US-A12.18, .19, .21, .26): a Serie whose period was skipped, whose change applied, or that paused.
  'recurring_schedule',
  // A12 US-A12.10: a one-off line of a Serie that left the list outside a run (`<serie>:<line>:<document>`).
  'recurring_one_off',
  // D243 cluster R, the Kasse: the Kassen, transfers, Gründe, counts, day closes, takings, voucher and counter sales,
  // and the journal entry a photographed Z report is filed on.
  'cash_register',
  'cash_transfer',
  'cash_reason',
  'cash_day_event',
  'cash_count',
  'pos_sale',
  'journal_entry',
  // KR1 (D285): a journal line's project, carried on the insert-only link table when the line itself names none.
  'journal_line_project',
  'cash_takings',
  'cash_voucher_sale',
  // Integration 2511 (D241 assets, D240 expenses): the asset master, its private share, an advance, a category.
  'asset',
  'asset_private_share',
  // anlagen-5: a purchase that is only planned.
  'asset_plan',
  'expense_advance',
  'expense_category',
  // Integration 2511 (D237 Kreditoren): the three-way match, a bill import, a bill series, a purchase order (its
  // short form), a supplier prepayment and a supplier credit note.
  'three_way_match',
  'vendor_bill_import',
  'bill_series',
  'po',
  'supplier_prepayment',
  'vendor_credit',
  // D264: a personal API token stamps `mint` and `revoke`.
  'api_token',
  // A46 K1: a group report read this company's books (entity id: the group).
  'group',
  // O01: a repair that TILL installs by itself (entity id: the version).
  'install',
] as const;

/** Every action the audit log can name. */
export const AUDIT_ACTIONS = [
  'create',
  'post',
  'allocate',
  'reverse',
  'close',
  'lock',
  'unlock',
  'record',
  'elect',
  'update',
  'archive',
  // D285: archived and replaced, the references moved to the named replacement.
  'archive_replace',
  'fx_revaluation_auto',
  'fx_revaluation_always',
  'fx_revaluation_never',
  'unarchive',
  'claim_owner',
  'invite',
  'set_role',
  // A19 US-A19.8: the lowest balance a person wants to be told about, alone. Not `update`: that word asks the bank again.
  'set_lowest_balance',
  'revoke',
  // C00. Both are their own word rather than reusing one above, and for the same reason `revoke` is
  // not `archive`: a merge is not an `update` (it retires one row onto another, one-way, and moves
  // every reference with it), and an anonymise is not a `revoke` or an `archive` (the row survives so
  // the posted documents keep their party, while the person inside it is erased). Reading either as a
  // master-data edit years later would understate exactly the acts this chain exists to record.
  'contact_merge',
  'contact_anonymise',
  // US-C00.H1. Three words, because whether the head office PAYS decides whose invoices its money settles: `update` would
  // hide the one thing an auditor asks.
  'head_office_set',
  'head_office_set_paying',
  'head_office_end',
  // E00. Neither reuses a word above, and the near misses are why. `file_delete` is not `archive`:
  // archiving is reversible and keeps the row, while this erases the metadata AND the bytes, which is
  // the one irreversible act in the capability. `file_retention` is not `lock` or `elect`: a period
  // lock decides what may be posted and an election picks a tax rule, while this moves the date on
  // which a business record stops having to exist. Reading either as a master-data edit years later
  // would understate exactly the two acts this chain is stamping them for.
  'file_delete',
  'file_retention',
  // A file that left one record for another, and a copy of a personnel file put on another record.
  'file_relink',
  'file_copy',
  // F5. Not `archive` and not `revoke`: the rule row survives, nothing about WHO may act moved, and
  // what changed is only whether the rule may keep firing unattended. Reading it as either would
  // overstate a one-column flip the operator can see on the Automations surface.
  'disable',
  // A21. Three words, each refused a near miss:
  //   - `apply` is not `allocate`: A14's `allocate` assigns an already-booked payment's Guthaben,
  //     while `apply` is the matching DECISION that causes the A14 booking in the first place. The
  //     resulting payment stamps its own `post`/`allocate` rows; this one records who decided.
  //   - `override` is not `reverse`: the reversal it drives stamps `reverse` on the PAYMENT
  //     already; this row records the human veto on the MATCH, which may also re-point or dismiss
  //     and so is wider than any one payment's undoing.
  //   - `set_auto_apply` is not `elect` (that word is tax-loaded: MWSTV elections) and not
  //     `disable` (the flip goes both ways, and the ON direction is the consequential one): it is
  //     the dial that decides whether money may move unattended.
  'apply',
  'override',
  'set_auto_apply',
  // Imports (stock, assets, payroll master): a person reversed a migration tie-out entry on an audited reason; the
  // entry itself stamps `reverse`, this row records who lifted the hold and why.
  'override_migration_tieout_hold',
  'activity_move_untaxed',
  // US-A07.33: opening the book gave periods filed before TILL kept returns the figures of that day.
  'take_over',
  // D00 G3 (US-D00.46): a person wrote one line of an item blocked for purchase (refuse), under the right
  // override_item_block; the line keeps the block warning with the override and its reason.
  'override_item_block',
  // D204: a migration control waived without a mandatory reason; an implementation task's status (set_<status>).
  'waive',
  'set_open',
  'set_done',
  'set_blocked',
  'set_not_applicable',
  // A20. `import` stamps the statement fact itself, once per genuinely new camt file (a re-import
  // dedupes and stamps nothing, the same shape `record` on `exchange_rate` uses for a duplicate
  // rate). `confirm` and `book` are the two decisions a DEBIT txn can reach, neither a near miss of
  // a word above: `confirm` is not `apply` (A21's word for a CREDIT decision on the OTHER queue) and
  // settles through A14 underneath it; `book` is not `post` (the journal entry it causes stamps its
  // own `entry`/`post` row already) and records that THIS txn was the reason a manual entry exists.
  'import',
  'confirm',
  'book',
  // A38. Two words, each refused a near miss:
  //   - `release` is not `reverse`: an Auflösung is a NEW posting (Dr provision / Cr target) that
  //     consumes the provision, never a mirror of the formation; the formation's mirror IS `reverse`.
  //   - `discard` is not `archive` (nothing is hidden for reference; a draft that never posted is
  //     retired for good) and not `cancel` (E03's word for a duty): it records that a described
  //     accrual or provision was withdrawn before it ever reached the journal.
  'release',
  //   - `release_reverse` is not `reverse`: it mirrors ONE release (`provision_release_reverse`), the
  //     provision stands with its balance restored; `reverse` mirrors the formation itself.
  'release_reverse',
  'discard',
  //   - `fee_reverse` (D169) is not `reverse`: it mirrors a dunning run's Mahngebühr only; the run, its
  //     levels and its letters stand, so "Mahnlauf storniert" would overstate it.
  'fee_reverse',
  //   - `refreeze_without_fee` (D174): an UNSENT letter's frozen demand drops the reversed fee; nothing else moves.
  'refreeze_without_fee',
  //   - `refreeze_without_fee_redated` (D174 Q9): the same re-freeze under `dunning.letter_date = today`;
  //     the letter carries the re-issue day. Not a second act, the same one with its date fixed.
  'refreeze_without_fee_redated',
  //   - `refreeze_override` (D174): one run's fee reversal deviated from the dunning settings, with a
  //     reason (it stands in the correcting entry's text). Not `override` of a lock or a rule.
  'refreeze_override',
  //   - `order_line_override` (D235 W0): an invoice made from a sales order was issued with another price or VAT
  //     code than its order line, with a reason (it stands on the order link row).
  'order_line_override',
  //   - `issue_question_override` (D346): an invoice was issued although TILL asked about it (a missing reference, a
  //     missing cost centre, a changed price); the reason stands in the document's history.
  'issue_question_override',
  //   - `agreed_price_departed` (D287, `documents.agreed_price_differs` = warn): an invoice was issued at another price than the
  //     quote it came from, and nobody had to say why. The lines stand on the invoice (`agreedPriceDiffers`).
  'agreed_price_departed',
  //   - `order_charge_rounding` (D235 critic m2): a shipping or packing part issued at a price that only carries the
  //     Rappen rounding of the charge's exact split; the row names the invoice line.
  'order_charge_rounding',
  //   - `override_proceeds_check` (D191): one disposal reversed although its proceeds document stands; the reason is on the correcting row.
  'override_proceeds_check',
  //   - `proceeds_cleared` (D192): a disposal took its proceeds from its invoice's sale line (the fact the
  //     ledger reads its booking mode from), never `post` again.
  'proceeds_cleared',
  //   - `override_proceeds_booking` / `override_cross_year_sale` (D192): one disposal booked against the
  //     workspace setting, its reason on the disposal's description.
  'override_proceeds_booking',
  'override_cross_year_sale',
  // D03 sales: `override_counted_since_issue` is the audited override of the counted-since-issue check,
  // and `hold` parks a sales order; neither is a near miss of an existing word.
  'override_counted_since_issue',
  'hold',
  // A25. Three words, each refused a near miss:
  //   - `comment` is not `record`: `record` mints a statutory input (a rate, a credit), while a
  //     comment only ever asks a question about a posting that already exists.
  //   - `flag` is not `override` or `reverse`: nothing is undone, the entry is merely marked as
  //     questioned until someone answers with an approval or a reversing entry.
  //   - `approve` is not `confirm`: `confirm` is A20's settlement decision about whose money
  //     arrived; this is the fiduciary sign-off that a posting was checked, the row the period
  //     lock then stands on.
  'comment',
  'withdraw_note',
  'restore_note',
  'flag',
  'approve',
  // G12. `go_productive` is not `create` and not `update`: creating a workspace stamps its own
  // `create` row, while this records the ONE irreversible transition a Testmandant makes, the moment
  // its `kind` moves sandbox -> live and it becomes real books. Reading it as an `update` years later
  // would understate exactly the act (the least reversible in the product) this chain exists to stamp.
  'go_productive',
  // D291. `seat_agent_restore` is not `invite`: nobody was asked. An agent's restore wrote the two seats of the copy, the
  // owner it acts for and its own.
  'seat_agent_restore',
  // G04 §0d: the last backup that could still be brought back, and one TILL did not find at its place, where only the entry goes.
  'delete_last',
  'delete_entry_only',
  // A46 K3: a paper handed to a partner company, taken from it or sent back, and «that is another bill» said by a person.
  'ic_send',
  'ic_take',
  'ic_reject',
  'ic_duplicate_override',
  // G04 item 22: a backup was loaded to see whether it comes back.
  'restore_tried',
  'restore_try_failed',
  // B00. `reopen` is not `unlock` (that word is A03's, about what may be POSTED in a period) and
  // not `unarchive` (nothing was hidden; a closed project is fully visible): it is the gated step
  // that puts a finished piece of work back in play so it can attract bookings again.
  // E03. Three words, each refused a near miss:
  //   - `complete` is not `close` (period-loaded) and not `approve` (A25's fiduciary sign-off on a
  //     posting): it records that a duty was finished, by whom.
  //   - `cancel` is not `archive` (reversible, row kept for reference) and not `revoke`
  //     (membership-loaded): a cancelled task is terminally "wird nicht erledigt".
  //   - `reopen` is not `update`: resurrecting a finished duty is the one edit that un-finishes
  //     work, and reading it as a retitle years later would understate it.
  'complete',
  'cancel',
  'reopen',
  // G22: an item marked not applicable with a reason (the conscious waiver, never a silent drop).
  'skip',
  // E02 HR-lite. Three words for the Spesen money-path, each refused a near miss:
  //   - `submit` is not `record`: a claim is handed on for review, no statutory input is minted.
  //   - `reject` is not `cancel` or `flag`: it terminally refuses a submitted claim with a reason,
  //     distinct from the claimant abandoning a draft and from A25's question-only flag on a posting.
  //   - `reimburse` is not `pay` (the A14 payment stamps its own row) and not `allocate`: it records
  //     that THIS claim was the reason an outgoing settlement exists. `approve` reuses A25's word (a
  //     sign-off that a posting was checked, which is exactly what approving a claim is).
  //   - `reverse_reimbursement` is not `reverse` (that word is the PAYMENT's own row, stamped by A14
  //     when reverse_payment undoes the outgoing settlement): it records the claim-side consequence,
  //     the reimbursed->approved walk-back that keeps the claim in step with the reopened 2260
  //     liability (D95). Its own word so the audit trail names WHICH act, the claim revert or the
  //     payment reversal, a reader is looking at.
  'submit',
  'reject',
  'reimburse',
  'reverse_reimbursement',
  // E01 e-signature lifecycle: `send` a request out, a signer `view`s it then `sign`s or `decline`s
  // it, the sender `withdraw`s it, a request `expire`s unsigned, and `delete` removes a never-sent
  // draft. Each is the attributable moment of a legal act on the signature request. `record_event`
  // emits `view` and `decline` through a status ternary, and since the conditional scrape landed in
  // `audit-vocabulary.test.ts` the coverage suite reads both branches: removing either word below
  // now fails the scan instead of passing silently.
  'send',
  'view',
  'sign',
  'decline',
  'withdraw',
  'expire',
  'delete',
  // F02 customer portal. Two words, each refused a near miss:
  //   - `deny` is not `revoke` (an operator ends access) and not `reject`: it records that a presented
  //     token was refused at resolve/accept time (expired, revoked, or scoped to another contact), the
  //     revDSG access-trail entry for an attempt that saw nothing. `create`/`send`/`revoke`/`view`
  //     reuse the words above (minting the grant, handing the link over, ending access, a successful
  //     token resolve is a read of the scoped data).
  //   - `accept` is not `approve` (A25's fiduciary sign-off on a posting) and not `confirm` (A20's
  //     settlement decision): it records that a customer accepted a quote THROUGH the portal, the
  //     attributable portal act on top of C02's own transition trail.
  'deny',
  'accept',
  // A31 document capture. Four words, each refused a near miss:
  //   - `intake` is not `import` (A20/A04 bulk-load a foreign dataset) and not `create`: it records
  //     that ONE supplier document entered the Belegeingang queue and was hashed and stored.
  //   - `extract` is the re-run/correction of a capture's proposed fields; no existing word names it
  //     (`update` is a generic record edit, and a capture's field history is append-only, not edited).
  //   - `commit` is not `post` (A31 posts nothing, P3) and not `book`/`confirm`: it records that a
  //     reviewed capture became an A17/E02 DRAFT. The posting of that draft is A17's own `post`.
  //   - `discard` is not `delete` (the E00 document survives) and not `cancel`/`reject`: it records
  //     that a queue row was set aside as not bookable, terminally but recoverably by re-upload.
  'intake',
  'extract',
  'commit',
  'discard',
  // A34: `export` records that a payroll hand-off ARTIFACT was produced (it is not `create`, which is
  // a data record, nor `post`, which is a ledger effect: an export writes a file, not a booking).
  // A34's wage-journal posting records `post` (already above), the money-path stamp it deserves.
  'export',
  // Q01 (D242): `upload` records that the provider wage file was stored under its gated record.
  'upload',
  // Q02 to Q04 (D242): a declared basis or wage, a garnishment set or ended, a payroll profile or absence detail.
  'declare',
  'set',
  'end',
  'payroll_profile_set',
  'payroll_absence_detail_set',
  // M02: `enable` records that a workspace owner turned the §I sync publish stream ON (the egress
  // consent act). Its OFF twin reuses `disable` (above), the same generic toggle the automation-rule
  // pause records: an auditor reads "Sync publishing enabled / disabled" from the entityKind + action.
  'enable',
  // A41.3 re-cut v2 (D184): the receipt assignment of a bank line, and a person's figure confirmation. Each
  // refused a near miss:
  //   - `beleg_assign` is not `link` or `attach`: it names WHICH captured receipt is the line's Beleg (TILL's
  //     unique pairing or a person's "Anhängen"), the one input the automatic booking reads.
  //   - `beleg_consume` is not `post`: the booking that used the receipt is its own `post`; this row says the
  //     assignment was spent by it.
  //   - `beleg_release` is not `revoke` or `delete`: the assignment ends (a person's "Lösen", or the engine
  //     when the receipt changed or stopped being unique) and the receipt goes back to the Belegeingang.
  //   - `confirm_figures` is not `confirm` (A20's settlement decision) and not `approve`: a person vouched for
  //     a capture's figures exactly as shown, which is what lets them back an unattended booking.
  'beleg_assign',
  'beleg_consume',
  'beleg_release',
  'confirm_figures',
  // A43 §2: `confirm_id_change` is not `confirm` (A20's settlement decision) and not `update` (which the same save
  // also stamps): a person confirmed that a table mapping derives event ids otherwise than the booked events,
  // the one act that can let the same rows book again.
  'confirm_id_change',
  // D206: a person confirmed that a table export lists whole days (the whole-day mode), and that the first or last
  // day of a whole-day file is complete (the import lets it in on that answer).
  'confirm_whole_days',
  'confirm_edge_day',
  // D206 (critic r2 M-B): a person's file days took the edge off a first or last day of the imported document.
  'file_days_inner',
  // D209: the agent approved a Vorschlag on the owner's word (the words themselves ride on the row, `ownerWord`).
  // Not `approve`: no person clicked; the owner said so in a message, and the agent recorded and ran it.
  'approve_on_owner_word',
  // The two stated-reason overrides a contact act can carry. Neither is `update`: each records that a refusal
  // was knowingly set aside, and by whom, which a plain edit would hide.
  'contact_archived_override',
  // D343 (C00 §2d): who blocked a customer, ended or paused them, set or decided their credit limit, and who made a
  // document all the same. The reason stands on the contact's timeline and in customer_override.
  'customer_block',
  'customer_unblock',
  'customer_days',
  'credit_limit_set',
  'credit_limit_ask',
  'credit_limit_withdraw',
  'credit_limit_accept',
  'credit_limit_reject',
  'customer_standing_override',
  'anonymise_anzahlung_override',
  // D234 W0 (B04 US-B04.11): a coverage change applied to a closed period still waiting to be billed, on a reason.
  'retainer_pending_override',
  'retainer_close_before_notice',
  // D234 W2 (A12): a period skipped on a reason, a resume that differs from the setting, a pending change the tick
  // applied, a Serie the tick paused for an unpaid invoice.
  'recurring_period_skipped',
  // D234 W3 (A12 US-A12.16): a Serie that never ran, deleted.
  'recurring_schedule_deleted',
  'recurring_resume_missed_override',
  'recurring_pending_change_applied',
  'recurring_paused_unpaid',
  // D234 W4 (A12 US-A12.23): a Serie's history, who changed it and when; the action names the kind of change.
  'recurring_schedule_created',
  'recurring_schedule_updated',
  'recurring_change_planned',
  'recurring_index_confirmed',
  'recurring_schedule_paused',
  'recurring_schedule_resumed',
  'recurring_schedule_ended',
  // US-A12.29: who let it mail its invoices by itself, and when.
  'recurring_send_switched_on',
  'recurring_send_switched_off',
  // A12 with A26: who stands behind a Serie that issues by itself.
  'recurring_agent_alone',
  'recurring_confirmed',
  // A12 US-A12.10: its document is issued, or a person said it was billed.
  'recurring_one_off_billed',
  'recurring_one_off_closed',
  // D234 W5 (A12 US-A12.23, the Mandat half): a Mandat's history, who changed it and when.
  'retainer_created',
  'retainer_updated',
  'retainer_change_planned',
  'retainer_pending_change_applied',
  'retainer_end_planned',
  'retainer_closed',
  'retainer_draft_voided',
  'retainer_tax_code_backfilled',
  // D243 R03 (ka-law-month-total): takings over several days booked with the audited span reason.
  'create_span_override',
  // Integration 2511 (D241 assets): audited overrides and the method change of an asset, a private-share line left out.
  'override_capitalise_min',
  'override_extra_depreciation',
  // A supplier's refund whose depreciation was treated otherwise than the company's setting.
  'override_refund_depreciation',
  // A depreciation run under another pro-rata rule than the company's.
  'override_pro_rata',
  'method_change',
  'private_share_line_excluded',
  // D240 expenses: a reimbursement paid or returned, by advance or owner account, a new payee, an own claim approved.
  'pay',
  'return',
  'reimburse_by_advance',
  'reimburse_owner_account',
  'reimburse_new_payee',
  'line_delete',
  'approve_own',
  // D237 Kreditoren: a proposal, a status report, a reclassification, a VAT correction, a retention release, a
  // pause and its resume, a prepayment or credit applied, a refund, a changed reference, a write-off, a linked line.
  'propose',
  'status_report',
  'reclassify',
  'correct_vat',
  'reclass_vat_box_once',
  // The step to book generation 62: the kept cost of a bill was read from its entry again. Nobody corrected the bill.
  'cost_read_again',
  'correct',
  'assign',
  'retention_release',
  'pause',
  'resume',
  'none',
  'prepayment_applied',
  // A47: an Anzahlungsrechnung drafted with its input VAT on a day whose setting says otherwise, with the reason.
  'prepayment_vat_override',
  'credit_applied',
  'credit_released',
  'refund',
  // More paid out than the customer had with the company: a row of its own beside the payment's `post`.
  'refund_over_credit',
  'update_reference',
  'write_off',
  'link_line',
  // D340 to D342 supplier bills: another due date, due in parts, taken back and opened as a copy; a paper a supplier owes.
  'change_due_date',
  'set_parts',
  'replace',
  'vendor_paper_asked',
  'vendor_paper_received',
  'vendor_paper_dropped',
  // D264: a personal API token is minted, not `create`d: the secret exists once, in the answer, and the
  // row keeps only its hash. Its end reuses `revoke`.
  'mint',
  // A46 K1: one row per company a group read reached, per call.
  'group_read',
  'companies_read',
  // US-B00.13: the budget of a project moved.
  'budget_change',
  // US-B00.14, US-B00.15: extra work agreed later, and a Kostendach passed or overridden with a reason.
  'addition_add',
  'addition_withdraw',
  'ceiling_override',
  'ceiling_passed',
  // US-E02.14: how a person pays a private part back, and that they did.
  'debt_way',
  'debt_paid_in',
  // A purchase order sent below the supplier's minimum, with its reason.
  'override_order_minimum',
  // J02 US-J02.10: a kept deposit is taken back.
  'take_back',
  // A18 US-A18.24: a person states whether the suppliers have the advice of a run that set credit notes off.
  'advice_sent',
  'advice_not_sent',
  // A16 US-A16.22: more time on an invoice, and the same taken back.
  'due_extended',
  'due_extension_taken_back',
  // What is still to come on a project, and the same taken out again.
  'estimate_set',
  'estimate_clear',
  // A bill on hold that a person paid all the same.
  'paid_despite_hold',
  // A24: a role that could cancel before the right had a name of its own was given it by the step to that book version.
  'cancel_right_given',
  // A07: a code of the Ziffern 410, 415 and 420 booked on the other side, as a person said it should be.
  'override_correction_code_side',
  // O01: the steps of that install, `repair_install_<step>` in src/api/repair-install-host.ts.
  'repair_install_started',
  'repair_install_waiting_for_npm',
  'repair_install_npm_gave_no_answer',
  'repair_install_backup_verified',
  'repair_install_fetched',
  'repair_install_proven_on_copy',
  'repair_install_called_off',
  'repair_install_waiting_for_job',
  'repair_install_waiting_for_quiet',
  'repair_install_handed_over',
  'repair_install_started_by_person',
  'repair_install_cancelled',
  'repair_install_interrupted_before_switch',
  'repair_install_interrupted_during_switch',
  'repair_install_failed',
  'repair_install_done',
  'repair_install_command_moved',
  'repair_install_command_not_moved',
  // US-A14: a person gave the account a customer's Skonto books on, with a reason.
  'skonto_account_override',
] as const;

export type AuditEntityKind = (typeof AUDIT_ENTITY_KINDS)[number];
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
