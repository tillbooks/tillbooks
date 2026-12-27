/**
 * A35 §4b: which verbs the dial governs at the transport seam, and the consequence sentence each of
 * them carries (`ActionDef.consequence`, one field, three consumers: G16's palette review, the MCP
 * client's confirmation prose, and the Vorschlag card).
 *
 * THE MAP IS THE CLOSED §H-ENUM SOURCE. A verb absent from it is not dial-governed: the transport
 * dispatch runs it exactly as before (A24 still gates it). Every mapped verb REQUIRES at least one
 * input field beyond `workspaceId`, asserted in `test/agent/trust.test.mjs` ("the dial map is
 * closed and sane"), so a bare-tenant probe can never draft a garbage payload.
 *
 * G00's engine-side P8 (an agent-authored `define_field` lands `draft = 1`) predates this wiring and
 * STAYS: an embedder calling `action.run` directly bypasses the transport seam, and the in-process
 * belt is what still drafts for them.
 */

import { lotDay } from '../inventory/lotDay.js';
import { takesPaymentBack } from '../ledger/undoRights.js';
import { CANCELS_ALWAYS } from '../access/cancelRight.js';
import { setOffStands, setOffsOfRun } from '../purchase/runSetOffs.js';
import { getSetting } from '../settings/settings.js';
import { widensAgreement } from '../sales/agreementDraw.js';
import { mergeMovesPrices, segmentChangeMovesPrices, segmentsOfContact, survivorOf } from '../sales/segmentLists.js';
import { isReferencedByPostedLine } from '../vat/taxCodes.js';
import { lowersWhatAPersonNamed } from '../sales/lotReservations.js';
import { limitRises, standingOpens } from '../sales/customerStanding.js';
import { CONSEQUENCE_FOR_VERB, consequenceFor, type Consequence } from './consequences.js';
import type { WorkspaceContext } from '../context.js';
import { SETTINGS, dialCapabilityForSetting } from '../settings/registry.js';

export { CONSEQUENCE_FOR_FAMILY, CONSEQUENCE_FOR_VERB, consequenceFor } from './consequences.js';
export type { Consequence, Reversibility } from './consequences.js';

/** Verb name -> the governing dial capability (one of A26's `DIAL_CAPABILITIES`). */
export const DIAL_CAPABILITY_FOR_ACTION: Readonly<Record<string, string>> = {
  // post: the double-entry journal itself. A reversal is a posting (it mints an entry).
  post_entry: 'post',
  reverse_entry: 'post',
  // issue: the moment a document becomes immutable and legally outward-facing.
  issue_invoice: 'issue',
  // A46 K3: another company sees the document from this moment on, as from an issue with the mirror on.
  ic_document_send: 'issue',
  // The partner company reads the reason, and the item is closed for good.
  ic_document_reject: 'send',
  issue_credit_note: 'issue',
  // US-J02.10: containers back are credit notes, issued at once when the setting says so.
  container_return: 'issue',
  // send: the outbound act a customer sees.
  send_invoice: 'send',
  // dun: the escalating reminder loop over A16's open items.
  propose_dunning_run: 'dun',
  discard_dunning_run: 'dun', // D161.3: removes a proposed run and frees its day
  dunning_run_edit: 'dun', // D344: one reminder's level, fee or text while the run is a proposal
  dunning_run_exclude: 'dun',
  record_held_back: 'dun', // D344: can keep an invoice out of a reminder run (dunning.held_back)
  settle_held_back: 'dun',
  extend_invoice_due_date: 'dun', // D344: puts a reminder, its fee and its interest off for one invoice
  issue_dunning_run: 'dun',
  send_dunning_run: 'dun',
  // pay: the settlement half of the money path.
  record_payment: 'pay',
  allocate_payment: 'pay',
  release_payment_allocation: 'pay',
  reverse_payment: 'pay',
  // vat-file: the statutory filing mark. Strong-default ask (D103).
  vat_mark_filed: 'vat-file',
  // customize: the structural write an agent most commonly wants.
  define_field: 'customize',
  update_field: 'customize',
  restore_field: 'customize',
  // G23 (D230): a form layout is workspace configuration, governed like a field definition. config_apply is
  // human-only (the engine refuses every governed seat), so it is not dial-governed.
  forms_set: 'customize',
  forms_reset: 'customize',
  // G24 K1: taking a configuration change set back is governed like the writes it undoes; inside the verb an agent
  // seat restores only the rows it could set through this family by hand (until K3b's judge).
  config_revert: 'customize',
  // plugin-install: third-party code into the workspace. Strong-default ask (D103).
  install_plugin: 'plugin-install',
  // D160.5: the two other writes that START third-party code. `enable_plugin` re-registers a disabled
  // plugin's capabilities and starts its sandbox; `refresh_plugin_compat` does the same for an
  // `incompatible` plugin whose range the core satisfies again. Ungoverned, a plugin a person stopped
  // could be started again by an agent with no Vorschlag. The stop button (`disable_plugin`) stays
  // free: see NOT_DIAL_GOVERNED.
  enable_plugin: 'plugin-install',
  refresh_plugin_compat: 'plugin-install',
  // D161.1 (owner, 11.10.2026): the access verbs. Uninstalling removes the manifest and the grants for
  // good (only an audit row remains) and there is no verb that brings the same install back, so it
  // waits for the person like the install it undoes.
  uninstall_plugin: 'plugin-install',

  // pay: the rest of the settlement surface, every verb that moves money out or matches a bank fact
  // to an open item. Each one settles or transmits, and none can be recalled once it has run.
  mark_batch_paid: 'pay',
  payment_batch_transmit: 'pay',
  // Q02 (D242): the net-pay run and the salary advance hand out a payment file and book the payment; the
  // payout profile decides where a person's pay goes. The agent drafts, a person approves.
  payroll_net_pay: 'pay',
  payroll_advance_post: 'pay',
  // Lohn US-Q02.9 (D282): `payroll_claim_settle` is NOT here: a person's act only, see NOT_DIAL_GOVERNED.
  payroll_payout_profile_set: 'pay',
  apply_qr_match: 'pay',
  override_qr_match: 'pay',
  confirm_match: 'pay',
  expense_claim_reimburse: 'pay',
  // D240: an advance moves money out to a person, the reimbursement's sibling.
  expense_advance_pay: 'pay',
  // post: the rest of the ledger surface, every verb that mints a journal entry (an original posting
  // or a reversing one). A reversal is a posting: it mints an entry and cannot itself be un-posted.
  create_entry_for_txn: 'post',
  wage_journal_post: 'post',
  // D171: the wage journal's undo mints the mirror, a posting like every sibling reverse.
  wage_journal_reverse: 'post',
  // Q01 (D242): a payroll settlement mints one entry, like the wage journal.
  payroll_settlement_post: 'post',
  payroll_accrual_post: 'post',
  post_vendor_bill: 'post',
  post_fx_revaluation: 'post',
  // A38: the five entry-minting writes (an accrual posts a pair, a Storno posts the mirror pair, a
  // provision is formed, released and reversed). The drafts and discards mint nothing and are not
  // governed, the H04 `asset_depreciation_run_create` precedent.
  accrual_post: 'post',
  accrual_reverse: 'post',
  provision_post: 'post',
  provision_release: 'post',
  provision_reverse: 'post',
  provision_release_reverse: 'post',
  fx_revaluation_reverse: 'post',
  vat_settlement_post: 'post',
  vat_settlement_reverse: 'post',
  expense_claim_approve: 'post',
  expense_debt_settle: 'post',
  // D240: the bulk approve posts once per claim through the single approve.
  expense_claim_approve_many: 'post',
  // D168: the approve's undo mints the mirror, a posting like every sibling reverse above.
  expense_claim_reverse: 'post',
  asset_acquire: 'post',
  asset_add_capitalisation: 'post',
  asset_depreciation_run_post: 'post',
  asset_depreciation_run_reverse: 'post',
  asset_dispose: 'post',
  // D170: the register's undo mints the mirror, a posting like every sibling reverse above.
  asset_transaction_reverse: 'post',
  inventory_valuation_post: 'post',
  inventory_valuation_reverse: 'post',
  landed_cost_allocate_confirm: 'post',
  landed_cost_reverse: 'post',
  // D169: the dunning fee's undo mints the mirror, a posting like every sibling reverse above.
  dunning_fee_reverse: 'post',

  // close-period: sealing an accounting period against further posting. A hard seal (close_year, and
  // a hard lock_period) cannot be reopened; a soft lock is reversible but still a governed write.
  close_year: 'close-period',
  lock_period: 'close-period',
  // F-08 (b), 2026-09-05: the SOFT close and its reopening join the family. A soft close is reversible,
  // but it is still the act that refuses every later posting into the month, and its reopening is the
  // act that lets postings back into a month a human had declared done. Both were absent, so an agent
  // closed and reopened months at will with no Vorschlag and no human screen (measured in J4.6, where
  // the ungoverned close_month then made the human's own approval fail period_locked). unlock_period
  // is reopen_month's twin over a soft lock_period (the lock itself is governed above), so it joins
  // for the same reason: undoing a human's seal is a governed act whether the seal was soft or hard.
  close_month: 'close-period',
  reopen_month: 'close-period',
  unlock_period: 'close-period',
  // go-live: the migration cutover into the real books. The least-reversible act in the product.
  go_productive: 'go-live',
  import_open_items: 'go-live',

  // customize, the membership verbs (D123, governance critic F3, 2026-09-05). D50 seats the local
  // `agent` as an owner on every local install, so the governed seat held `manage_members` and these
  // four executed at once with a trace row and no Vorschlag: an agent could seat a person as `owner`,
  // and the ungoverned seat it minted became real the moment someone redeemed the token. Who may see
  // the books, and with which rights, is the workspace's structure the way a field definition is (the
  // G01 denylist already classes all four as governing acts), so a governed seat PROPOSES a membership
  // change and the human approves it. The approval replays as the approver (P3), which restores the
  // premise "the inviter is human" by construction rather than by assumption. A governed seat may still
  // invite any kind: the invite drafts like any other governed write. `accept_invite` stays outside the
  // map: it takes no `workspaceId` (pre-tenant, F8) and redeems a token a human already issued.
  invite_member: 'customize',
  set_role: 'customize',
  set_member_suspended: 'customize',
  set_member_expiry: 'customize',
  set_role_action_rights: 'customize',
  set_role_area: 'customize',
  copy_role: 'customize',
  set_members: 'customize',
  revoke_member: 'customize',
  define_role: 'customize',
  // D142, critic F4: the daily statement fetch's schedule is a governing setting of the same kind. It
  // decides when the owner's bank is contacted unattended and WHO that fetch runs as (the setter, since
  // critic F1), so a governed seat proposes it and the human approves; the approval replays as the
  // human, who then becomes the fetch's actor.
  set_bank_sync_schedule: 'customize',
  // A36 §4.7 (D150): "nothing is missing in this statement gap" decides whether the books are complete,
  // so a governed seat proposes it and a person approves (the engine also refuses a governed seat, so an
  // `auto` dial cannot make it an agent's act alone; the approval replays as the person).
  confirm_statement_gap: 'pay',
  revoke_statement_gap_confirmation: 'pay',

  // A39, the bank inbox (spec A39 D-A39.4): the two single-capability writes (their `agent.verb.*`
  // labels live in the Studio, which `test/attention/verb-labels.test.mjs` requires of every name-mapped
  // verb). `book_bank_line` stays input-keyed below: its consequence depends on its target (post for
  // accounts and matches, pay for settlements). `reopen_bank_line` keeps the stricter `pay` (it can
  // reverse a settlement).
  answer_bank_line_payout: 'post',
  ignore_bank_line: 'post',
  // D178 point 19: an agent may PROPOSE a duplicate answer; a person with post approves it.
  resolve_possible_duplicate: 'post',
  reopen_bank_line: 'pay',
  // D167 (A39 §13.1): a standard steers the bulk button (its lines read `sure`), so a governed seat
  // proposes it and a person approves, under `post` like a booking to accounts.
  set_bank_standard: 'post',
  clear_bank_standard: 'post',
  // D185, the settlement socket: the import posts one entry per event (a booking, so `post`, never the
  // cheaper `pay` of a statement import that books nothing), and the template decides where every later
  // settlement entry goes, exactly as a Buchungsregel does.
  import_settlement: 'post',
  set_settlement_template: 'post',
  // A43 §2: the table mapping decides how later tables become the events the import books, as the template does.
  set_settlement_table_mapping: 'post',
  // D198: the pull posts exactly as the import does.
  pull_settlement: 'post',
  // D216 W3: a 0.00 payout's members booked with their payout post exactly as the import does.
  book_settlement_payout: 'post',
  // D243 R03 / R05: the Tagesumsatz and a voucher sale each post one entry (ka-mcp-photo-z: the agent's Z report
  // takings arrive as a Vorschlag a person approves).
  post_cash_takings: 'post',
  sell_voucher: 'post',
  // US-J02.10: a kept deposit is one entry, and so is its way back.
  container_keep: 'post',
  // A42: an answer decides what the import and the pull post, so it is dialled like them (an agent's call
  // drafts a Vorschlag; a person decides it).
  set_settlement_event_ignored: 'post',
  // A43 §2a: what a second reading of a source is; it books, reverses, or lets the payout book.
  state_settlement_reading: 'post',
  answer_settlement_rows: 'post',
  answer_settlement_sale: 'post',
  state_settlement_numbers: 'post',
  state_settlement_pair: 'post',
  book_settlement_sales: 'post',
  // D213 R9: the test-track and handled-outside answer is a person's act that an agent may now PROPOSE: its call
  // drafts under `post` (default ask) and a person's approval runs it (the verb refuses a governed seat that runs it).
  resolve_settlement_event: 'post',

  // The governance check of 28.09.2026 (one appended block). A static reference graph over `src/`
  // (`test/agent/dial-covers-entry-minting.test.mjs`) found these write verbs reaching `postEntry`
  // with no dial mapping, so an agent at the default `ask` minted an entry with no Vorschlag. That
  // test now derives the minting verbs from the code, so the next one fails there, not in a review.
  // post: A17's other two entry-minting verbs. `void_vendor_bill` reverses a posted bill's purchase
  // entry (a reversal is a posting); `record_expense` is the one-step twin of `post_vendor_bill`.
  void_vendor_bill: 'post',
  // D237: a migrated write-off books an entry (post); a reference decides what a run sends and the hold
  // whether it pays (pay).
  write_off_migrated_vendor_bill: 'post',
  // D237: the two corrections of a posted bill each book an entry.
  reclassify_vendor_bill: 'post',
  correct_vendor_bill_vat: 'post',
  approve_vendor_bill: 'post',
  // D237 (kr-rec-series): the generator may post (bills.recurring_mode = post), so it is governed like a post.
  run_due_bill_series: 'post',
  resolve_bill_series_missed: 'post',
  // A series is a standing order to book: under `bills.recurring_auto` the scheduler makes its bills in the owner's name,
  // posted under `bills.recurring_mode` = post. Both settings can be turned on later, so the series itself is what a
  // person says yes to, whatever they say today (the `set_vorlage_schedule` precedent). Resuming one is input-keyed below.
  create_bill_series: 'post',
  // A49: posting, refunding and voiding a credit each book an entry; a set-off decides what is paid.
  post_vendor_credit: 'post',
  refund_vendor_credit: 'post',
  void_vendor_credit: 'post',
  apply_vendor_credit: 'pay',
  release_vendor_credit_application: 'pay',
  release_payment_batch: 'pay',
  import_pain002: 'pay',
  // D237 (kr-ven-iban-approve): an agent may PROPOSE the confirmation; the person who approves runs it as their own.
  confirm_creditor_iban: 'pay',
  create_supplier_prepayment: 'post',
  apply_supplier_prepayment: 'pay',
  release_supplier_prepayment_application: 'pay',
  release_bill_retention: 'post',
  refund_supplier_prepayment: 'post',
  write_off_supplier_prepayment: 'post',
  release_supplier_prepayment_use: 'post',
  void_supplier_prepayment: 'post',
  update_vendor_bill_reference: 'pay',
  change_vendor_bill_due_date: 'pay',
  correct_vendor_bill: 'post',
  drop_vendor_paper: 'pay',
  set_vendor_paper: 'pay',
  set_vendor_bill_parts: 'pay',
  set_vendor_bill_hold: 'pay',
  record_expense: 'post',
  // post: the opening seeds that book into the live journal (owner decision, 28.09.2026: govern them).
  // `set_opening_balances` joined them under D158 (below).
  set_bank_opening_balance: 'post',
  asset_opening_balance: 'post',
  // D241 an-io-import: one opening per imported asset, the asset_opening_balance family.
  asset_import: 'post',
  // D241: the posting corrections ride `post`, like asset_acquire.
  asset_capitalise_from_bill: 'post',
  asset_extra_depreciation: 'post',
  asset_reduce_cost: 'post',
  asset_split: 'post',
  asset_private_share_post: 'post',
  asset_private_share_reverse: 'post',
  asset_method_change: 'post',
  asset_cost_center_shares_set: 'post',
  inventory_valuation_opening: 'post',
  import_opening_balances: 'post',
  // D285 KR1 (US-A01.K28): linking booked lines to their project changes what the project reports read.
  project_line_link: 'post',
  // D285 KR2 (US-A01.K31): a required rule decides whether a later booking posts (costing.missing_axis refuse).
  account_axis_rule_set: 'post',
  // go-live: the migration steps commit migrated data into the live books and reverse it again, the
  // cutover family `import_open_items` and `go_productive` already sit in.
  migration_commit_step: 'go-live',
  migration_rollback_step: 'go-live',
  // customize: letting an automation rule fire (non-author critic R3-2, owner decision 28.09.2026). A rule
  // fires its verb as its AUTHOR, internally, outside the seam; an agent seat enabling its own rule at
  // `ask` had a `post_entry` rule post and an `issue_invoice` rule issue with no Vorschlag. The input is
  // only the rule id, so the verb it fires cannot be read here: `customize` is the input-only answer.
  // The transport seam reads the STORED rule (`ruleTier.ts`, D141.5 R4-1) and drafts at the stricter of
  // this and the tier of the verb the rule fires. The approval replays as the human, so every rule that
  // starts to fire has a human behind it.
  enable_automation_rule: 'customize',

  // pay: the master data that decides WHO a payment reaches (critic phase0-installable r1, P0.4e-5b).
  // Neither verb moves money itself, but each redirects every later payment that relies on it, and the
  // human then approves a batch or an invoice whose payee they may not re-check. So a governed seat
  // proposes the change and the human approves it at the pay tier. `set_creditor_bank_profile` is the
  // IBAN a vendor is paid AT (every later pain.001 batch reads it); its QR-bill twin
  // `set_creditor_profile` has no required field, so it is input-keyed below (on its IBAN fields).
  set_creditor_bank_profile: 'pay',
  // US-C00.H1: the other side of the same question: whose invoices the money of a head office may settle.
  contacts_set_head_office: 'pay',

  // --- D156 point 3 (10.10.2026): what cannot be undone, one appended block ----------------------
  // Until this block only 77 of the 448 writes ran through the dial, and the local agent sits in the
  // owner seat, so it anonymised and merged contacts, deleted files and hard-deleted master data with
  // no Vorschlag. `test/agent/dial-covers-irreversible.test.mjs` derives the population from the G01
  // denylist's leg tags (`NOT_AUTOMATABLE_LEGS`): every leg (a) and leg (f) verb is governed here, by
  // an input-keyed rule below, or named in `NOT_DIAL_GOVERNED` with its reason.
  //
  // erase: the act removes something for good, and no verb brings it back.
  contacts_anonymise: 'erase', // blanks a person's data and notes across the whole merge identity
  contacts_merge: 'erase', // re-points everything onto the survivor and tombstones the duplicate; no unmerge
  files_delete: 'erase', // the metadata row and the bytes, once retention has run out
  delete_account: 'erase', // hard delete of a never-posted account
  delete_cost_center: 'erase', // hard delete of an unreferenced cost centre
  delete_opening_draft: 'erase', // hard delete of the unposted opening draft
  delete_draft: 'erase', // hard delete of an unposted journal draft
  delete_item: 'erase', // hard delete of an unreferenced item
  deals_delete: 'erase', // D235 W5 (US-C01.11): hard delete of a deal nothing points to, under deals.allow_delete
  deals_merge: 'erase', // D235 W5 (US-C01.19): moves activities, tasks and the quote link and archives the second deal; no unmerge
  item_categories_delete: 'erase', // hard delete of an empty category
  line_set_delete: 'erase', // A10 US-A10.33: a saved set of lines and its rows
  contact_template_delete: 'erase', // hard delete of a template for new customers; no contact changes
  price_lists_delete: 'erase', // the list and every dated price row it holds
  price_lists_unset_price: 'erase', // one dated price row, or all of them for the item
  sign_requests_delete_draft: 'erase', // hard delete of an unsent signature request
  time_delete: 'erase', // hard delete of an open or submitted ArG working-time row
  project_delete: 'erase', // hard delete of a draft project and its phases
  project_phase_delete: 'erase', // D239: hard delete of a phase nothing points at
  po_delete: 'erase', // D236 ek-list-delete: hard delete of an unreferenced draft order and its lines (purchasing.allow_delete_draft)
  discard_testmandant: 'erase', // hard delete of the trial workspace and every row under it
  discard_orphan_testmandant: 'erase', // the same, for a trial workspace no plan links any more
  discard_demo_workspace: 'erase', // hard delete of a demo workspace and every row under it
  gl_archive_purge: 'erase', // destroys archived periods after the OR 958f retention
  env_reset: 'erase', // wipes an environment's data root and rebuilds it
  env_delete: 'erase', // removes an environment's data root
  env_copy: 'erase', // replaces the target environment's data with the copy
  // Two writes OUTSIDE the denylist that delete for good all the same (G01 lets a rule fire them, a
  // separate question): a backup is the way back for everything else, and a report's run history is
  // gone with its definition. Governed so "what cannot be undone waits for you" holds for them too.
  delete_backup: 'erase', // the backup or export file on disk and its history row
  reports_delete: 'erase', // the definition and its run history; retained E00 documents stay
  // share: consent for data leaving this machine or for outside access to it. A family of its own
  // rather than `customize`: a grant of `customize` at `auto` (fields, roles, schedules) must not
  // quietly also let the agent publish the books or open them to a supplier, and the consequence is
  // not "the earlier setting is not kept" but "what was shared stays shared".
  sync_publish_enable: 'share', // starts egress: the publish stream, backfilled with past postings
  vendor_portal_grant: 'share', // a live token link into a supplier's orders and payment advices
  // D157 (owner decision 3): the customer-portal SEND is the governed act. A grant minted by
  // portal_grant_create is a draft whose token opens nothing (`isLive` in grants.ts requires the
  // hand-over), so the create left the dial (NOT_DIAL_GOVERNED below) and this is where access opens.
  portal_grant_send: 'share', // activates the link: from then on it opens the records it names
  // D156 critic F2: the outbound writes the population sweep found ungoverned. Each sends a document
  // to someone outside, or mints the link that lets them act on it, and each had an in-verb confirm
  // the agent could set itself.
  ebill_transmit: 'send', // the invoice into the customer's e-banking over the eBill service
  quotes_send: 'send', // numbers and freezes the quote and mints its online accept link
  sign_requests_send: 'send', // the document to the e-signing service
  // The bank channel: TILL generates the keys and sends the bank its INI/HIA setup; once active,
  // statements and (on the managed rail) payments flow over it. The pay tier, the rail money takes.
  bank_channel_connect: 'pay',
  // go-live: the two declarations that a cutover is finished. Neither has a reopen verb.
  implementation_project_close: 'go-live',
  migration_close_plan: 'go-live',
  // D156 Q6 (owner via coordinator, 10.10.2026): the G09 approval a money-path commit is gated on. The
  // local agent holds `commit_migration`, so it recorded the "human approval" itself. Now its call
  // drafts, the approval replays as the human, and a human-granted go-live=auto still lets a
  // permissioned service identity commit unattended (G09 §5).
  migration_record_approval: 'go-live',

  // --- D158 (10.10.2026): the five irreversible writes the D156 sweep missed, one appended block ------
  // A non-author critic found them: the coverage test built its population from denylist legs (a) and
  // (f) plus an erasing-name pattern, which never sees a seal, a lock or an issue. It now also reads
  // every `final` consequence and every seal/lock/commit/issue/close/finalise/post name.
  //
  // post: the opening position, ONE posted entry per year. Its old written exception (drafting it
  // returned 200 for an unbalanced set before the verb's own `unbalanced` refusal, breaking A04's
  // REST/MCP parity) is fixed at the root: the seam runs the verb's own checks first
  // (`ActionDef.prevalidate`), so an invalid set is refused with the same 422 drafted or direct.
  set_opening_balances: 'post',
  // close-period: locks the period's approved time as the ArG working-time record. No verb unlocks it,
  // and locked time is never billable (B02 and B04 bill only `approved` time).
  time_lock: 'close-period',
  // close-period (D239 pj-appr-reopen): lifting an approval or a lock of the ArG working-time record is the
  // close family's act in reverse, the time twin of reopening a period; a stored rule never runs it either.
  time_reopen: 'close-period',
  // close-period (D239 pj-perm-reopen): reopening a closed project is the project twin of reopening a period,
  // with a reason and its own right; a stored rule never runs it.
  project_reopen: 'close-period',
  // close-period: the two stocktake commits seal the count at its freeze date and mint every difference
  // as a stock movement. D01's committed session is the OR 958c Bestandesnachweis; J04's is only when it
  // is a FULL stocktake (a cycle count returns `bestandesnachweis: null`). A sealed session never reopens;
  // the stock is corrected by a new adjustment. NOT `post`: neither mints a journal entry (the valuation
  // run books later, governed under post), and `post` is the family of the verbs that do (the accent
  // guard, test/style/accent-money-commit-only.test.mjs, reads it so). The seal of a period-end record
  // is the close family's act, the same tier as `time_lock`.
  stock_stocktake_commit: 'close-period',
  inventory_stocktake_commit: 'close-period',
  // issue: the delivery note leaves stock and the order counts the goods as delivered. An order with an issued
  // note can no longer be cancelled; only `delivery_note_reverse` (D235 W1) lowers `delivered_qty` again.
  delivery_note_issue: 'issue',
  // issue (D235 W1, US-D03.27): the reversal puts the goods back in stock and lowers the delivered quantity; the
  // note stays as a reversed Beleg, and there is no way back (a new note ships again).
  delivery_note_reverse: 'issue',
  // send (D235 W2, US-D03.30): the Auftragsbestätigung leaves the building by mail, the invoice send's posture.
  sales_order_send: 'send',
  // issue (A10 US-A10.34): a word of a document the customer already holds. Nothing is booked, and the paper as issued stays.
  issued_document_edit: 'issue',
  // issue (D235 W4, US-D03.35): a hold stops the order's delivery and invoicing until released, so it can stop an
  // invoice (a money key's verb); the release lets it bill again. Both post nothing and carry an audited reason.
  sales_order_hold: 'issue',
  sales_order_release: 'issue',
  // send (D235 W4, US-D03.29): the delivery notice leaves by mail with the filed Lieferschein, the invoice send's posture.
  delivery_note_notify: 'send',
  // close-period: surfaced by the widened sweep. Abandoning a checklist run ends that period's
  // checklist and what was answered in it: `checklist_start` hands back the abandoned run, only its explicit
  // `restart` opens a fresh one, and until then the period's close or MWST checklist stops asking.
  checklist_abandon: 'close-period',

  // --- D158 critic round 1: the population now holds denylist leg (b) and `abandon` names ----------
  // erase (owner decision 11.10.2026, was go-live): abandoning deletes the Testmandant these books
  // created for good, through the same guarded path as `discard_testmandant`, beside it in this family.
  // `abandonPlan` refuses only a CLOSED plan, so it also moves a live plan to `abandoned`, and
  // `closePlan` then refuses `plan_not_live` for good. Its confirm step is satisfied by the approval
  // (APPROVAL_CONFIRMS_FIELD below).
  migration_abandon_plan: 'erase',
  // close-period: A25's sign-off on a posted entry, the judgment the period lock and the filing exports
  // stand on (denylist leg (b)). It is metadata a later `flag_entry` supersedes, but a person signs it:
  // the governed seat proposes and the approval replays as the human. NOT `post`: it mints no entry.
  approve_entry: 'close-period',
  approve_entries: 'close-period',
  unflag_entry: 'close-period',
  // pay: D02's three-way match accepts a supplier bill against what arrived (with `override`, over the
  // price tolerance). There is no unmatch for a `po_match`, the billed quantity then blocks
  // `goods_receipt_reverse` (`line_already_billed`), and a fully billed order closes. It moves no money
  // itself; it decides that a bill the pay run settles was owed. NOT `post`: it mints no entry.
  match_bill: 'pay',

  // --- D161 (owner, 11.10.2026): the approval map, one appended block -----------------------------
  // D160 set the boundary by consequence: every write tagged books, statutory, outbound, access or erase
  // in `docs/planning/reversibility/map.json` waits for the person by default. These are the ones that
  // did not yet; `test/agent/dial-covers-d161.test.mjs` reads the map and holds every one governed (by
  // name here, by an input-keyed rule below, or in NOT_DIAL_GOVERNED with the reason it cannot be).
  //
  // vat-file: the MWST elections and settings. Each decides what a return computes (method, timing,
  // registration, the Art. 88 basis, the Art. 45 rate basis), so they sit with the filing claim itself,
  // under its strong default, rather than with `customize`, which a person grants to let the agent shape
  // fields and roles.
  set_vat_method: 'vat-file',
  vat_configure: 'vat-file',
  vat_filing_rhythm_set: 'vat-file',
  vat_saldo_declaration_basis: 'vat-file',
  set_fx_method: 'vat-file',
  // r-due-extend (12.12.2026): the ESTV extension of a period's filing date sits with the filing claim.
  vat_due_extend: 'vat-file',
  vat_box_add: 'vat-file',
  vat_box_remove: 'vat-file',
  // A07 §3.1b: it decides a Ziffer of the return, so it sits with the filing claim too.
  state_reversal_method: 'vat-file',
  vat_mark_paid: 'vat-file',
  // It decides what a booking says about its MWST, so it sits with the booking.
  vat_no_code_state: 'post',
  // customize: the rate table the books read when they convert, the role list, the outward templates and
  // texts, and re-driving a stuck automation run (the rule family's floor; `ruleTier.ts` still drafts
  // it at the stricter tier of the verb the stored run fires).
  record_exchange_rate: 'customize',
  import_exchange_rates: 'customize',
  load_exchange_rates: 'customize',
  exchange_rate_correct: 'customize',
  archive_role: 'customize',
  update_document_template: 'customize',
  set_default_document_template: 'customize',
  dispatch_text_upsert: 'customize',
  retry_automation_run: 'customize',
  // pay: the bank feed, the payment runs before they are paid, the three-way match, the matching queue,
  // the payee master data, the auto-settle switch, the write-off offer (D161.3) and the approval of a
  // purchase request (D161.3: it commits money once the order follows).
  bank_sync: 'pay',
  create_bank_account: 'pay',
  record_incoming_credit: 'pay',
  set_qr_auto_apply: 'pay',
  import_camt: 'pay',
  import_camt_files: 'pay',
  // D178 (A20 §11.4): the one statement door for every format, `import_camt`'s family.
  import_bank_statement: 'pay',
  // D178 (A20 §11.3, security review): a CSV mapping decides how every later import reads amounts and
  // signs (a swapped debit and credit column is a wrong bank fact on every line), so an agent's change of
  // it waits for a person with the pay right, exactly like the import it steers.
  set_bank_csv_mapping: 'pay',
  create_payment_batch: 'pay',
  generate_pain001: 'pay',
  discard_payment_batch: 'pay',
  // D237: a supplier's payment options and taking a bill out of a run are payment preparation.
  set_creditor_payment_options: 'pay',
  remove_payment_batch_item: 'pay',
  liquidity_plan_draft_batches: 'pay',
  match_three_way_create: 'pay',
  match_three_way_override: 'pay',
  match_three_way_reverse: 'pay',
  set_write_off_threshold: 'pay',
  requisition_approve: 'pay',
  // erase: D161.3, `bank_channel_disconnect` destroys the channel's EBICS keys in the keystore on
  // `retire` and nothing restores them (a reconnect mints a new connection with new keys and a new INI
  // letter). Erase, not pay: the act is the destruction, the stop of the money rail is its side effect.
  // `block` is the milder mode of the same verb and drafts with it; one verb, one family.
  bank_channel_disconnect: 'erase',
  agent_prose_delete: 'erase',
  mail_reindex: 'erase',
  // issue: a binding document comes into being (an accepted quote, a signed document) or an invoice
  // schedule starts, ends or runs. `end_recurring_schedule` per D159.5.
  sign_requests_complete: 'issue',
  // The customer-portal accept, by an agent seat holding a live token (coordinator, D161 follow-up). It
  // takes no workspaceId: the transport seam resolves the grant's workspace from the token hash for this
  // one named verb (`TOKEN_WORKSPACE_VERBS`, src/api/agent-gate.ts) and drafts there; a bad token is
  // refused by the verb exactly as before. The hosted page and every person are not the agent seat.
  portal_quote_accept: 'issue',
  resume_recurring_schedule: 'issue',
  end_recurring_schedule: 'issue',
  // D234 W2 (US-A12.19): a skipped period is never billed, so the agent drafts it for the owner.
  skip_recurring_period: 'issue',
  // D234 W3 (US-A12.16): a copy mints a generator, a delete removes a never-run one; the agent drafts both.
  duplicate_recurring_schedule: 'issue',
  delete_recurring_schedule: 'issue',
  // send: the purchase-order documents a supplier receives, and the notices a person receives.
  po_send: 'send',
  po_amendment_apply: 'send',
  // D236 ek-send-mail: the filed order, amendment or Storno mailed to the supplier, the invoice send's posture.
  po_mail: 'send',
  requisition_convert_to_po: 'send',
  notifications_deliver: 'send',
  notifications_run_digest: 'send',
  // share: what a supplier sees in the portal, a feedback report leaving the machine, and access to the
  // person's own mail store.
  vendor_portal_remittance_create: 'share',
  prepare_feedback: 'share',
  mail_connect: 'share',
  // plugin-install: third-party code starting, leaving or flipping state. `enable_plugin`,
  // `refresh_plugin_compat` (D160.5) and `uninstall_plugin` (D161.1) are governed above, on one line each.
  // close-period: the statutory record. Sign-offs (time, stocktake lines, checklist items) and the
  // Belege the OR 958f retention binds (a receipt on a bill, a file version, a file linked to a record).
  inventory_stocktake_approve_lines: 'close-period',
  // (`time_approve` is close-period too, by an input-keyed rule below: an empty selection approves
  // nothing and the verb refuses it, so drafting it would break A04's REST/MCP parity.)
  checklist_item_skip: 'close-period',
  checklist_item_reopen: 'close-period',
  attach_receipt: 'close-period',
  files_new_version: 'close-period',
  files_link: 'close-period',
  // go-live: the cutover's own record. `migration_waive_control` per D159.5.
  migration_waive_control: 'go-live',
  gl_archive_import: 'go-live',
  // stock (new family, D161): thirteen writes that move or value stock and mint no journal entry.
  receipt_record: 'stock',
  goods_receipt_post: 'stock',
  goods_receipt_accept_lines: 'stock',
  goods_receipt_reverse: 'stock',
  stock_move: 'stock',
  stock_run_valuation: 'stock',
  inventory_move: 'stock',
  inventory_transfer: 'stock',
  lot_merge: 'stock',
  // US-J02.7: sending what a place asked for is a transfer. Asking and closing move nothing.
  stock_request_send: 'stock',
  // US-J02.8: a day of a repeat is a movement like any other. Writing one down, skipping a day and closing move nothing.
  stock_repeat_book: 'stock',
  inventory_valuation_set_default: 'stock',
  inventory_valuation_set_item_method: 'stock',
  inventory_writedown_set: 'stock',
  inventory_writedown_release: 'stock',
  inventory_writedown_takeover: 'stock-takeover',
  inventory_adjust: 'stock',
  inventory_adjust_batch: 'stock',
  inventory_adjust_reverse: 'stock',
  // D236 Einkauf (A55 supplier returns): sending goods back and reversing that move stock and the order quantity,
  // minting no journal entry, the goods-receipt pair one family over.
  supplier_return_send: 'stock',
  supplier_return_reverse: 'stock',
  // D353: the supplier's yes. It lifts what only a person may pass over (a return without agreement, a declined one).
  supplier_return_agree: 'stock',
  // customize (N00): the house notes every agent reads in `workspace_brief`. The settings writes' floor
  // family: an agent's note waits for the owner as a Vorschlag at the default level.
  hausbuch_note_set: 'customize',
  hausbuch_note_archive: 'customize',
  // post (N04): a Dauerbuchung schedule books a Vorlage on its due dates, so a governed seat proposes it
  // under `post` like the booking itself (and mode `post` is a person's act: refused human_only before any
  // draft). The grant is human-only and the stops (revoke, clear) and "Gesehen" are exempt by their tags.
  set_vorlage_schedule: 'post',
  // catalog (D00 S6 narrowed): the item master and the list prices an invoice line is filled from. By name, every
  // call (a rename too): master data is cheap to approve. items_bulk_update and price_lists_upsert are input-keyed
  // below (a dry run writes nothing; a list rename re-scopes nothing).
  create_item: 'catalog',
  update_item: 'catalog',
  items_upsert: 'catalog',
  items_import_commit: 'catalog',
  price_lists_set_price: 'catalog',
  item_set_tracking_mode: 'catalog',
  // US-J01.17: the days a new lot of an item starts with are master data of the item.
  lot_item_days_set: 'catalog',
  // US-J02.10 (L1 of the containers critic, 26.12.2026): what is a container, what travels in it and which VAT code its
  // kept deposit carries is item master data. It was run unasked for an agent seat; now it is proposed like its neighbours.
  container_set: 'catalog',
  // D00 G1 (US-D00.37, .48): a unit and its factor, a group price and a price decision are catalog master data.
  item_unit_set: 'catalog',
  unit_conversion_set: 'catalog',
  price_lists_set_group_price: 'catalog',
  price_change_decide: 'catalog',
  // D343: a person agrees to a higher credit limit; an agent can only prepare the answer.
  contacts_decide_credit_limit: 'issue',
  // D04.4a: a price rule as a draft is catalog master data; it prices nothing.
  price_rules_draft: 'catalog',
  price_rules_drop: 'catalog',
  // D00 G3 (US-D00.44, F30): a site row's stock type, purchase block and negative rule decide what may post at a
  // warehouse (ITEM_SITE_MONEY_COLUMNS), so an agent's call is a Vorschlag like update_item.
  item_site_set: 'catalog',
  // D03 US-D03.42: the list of items that may stand in for one; it changes no price and no stock.
  item_substitute_set: 'catalog',
  // D03 US-D03.55: a lower number lets goods out that this customer would not take.
  customer_days_left_set: 'catalog',
  // D00 G3 (US-D00.53): a copy writes the same site money columns into every target, so it is governed alike.
  item_copy_to_sites: 'catalog',
  // D00 US-D00.25: putting a field back writes it like update_item.
  item_history_restore: 'catalog',
  // D243 R01: a cash entry is a posting (one A02 entry on the Kasse), governed like post_entry; the import posts
  // one per row. The Gründe are workspace configuration, governed like the house notes.
  book_cash_entry: 'post',
  import_cash_book: 'post',
  set_cash_reason: 'customize',
  archive_cash_reason: 'customize',
  // D243 R02 (ka-mcp-count-human, k14, n33): counting and closing the Kasse are a person's act. Governed under
  // `post` (a count books its difference, a close seals a day against posting), so an agent's call becomes a
  // Vorschlag: the draft count a person approves. Run by the governed seat itself it is refused `human_only` by the
  // engine unless the owner set `cash.agent_counts` = granted (a human-only setting).
  record_cash_count: 'post',
  confirm_cash_count: 'post',
  reverse_cash_count: 'post',
  close_cash_day: 'post',
  reopen_cash_day: 'post',
  // D243 R04: the counter sale. The sale, the return and the void book money under `post` (an agent's sale is a
  // Vorschlag at the default level, the dial a person sets); the receipt e-mail goes to a customer under `send`.
  pos_sale_post: 'post',
  pos_refund_post: 'post',
  pos_sale_void: 'post',
  pos_receipt_email: 'send',
  // D243 R06: the Kassen are money accounts and a transfer mints an entry, so an agent's call waits for a
  // person with the posting right at the post tier.
  create_cash_register: 'post',
  update_cash_register: 'post',
  archive_cash_register: 'post',
  unarchive_cash_register: 'post',
  transfer_cash: 'post',
};

/**
 * The governed verbs whose effect reaches beyond the workspace they name: an environment is a data root
 * on this host. The transport seam resolves their level with `instanceEffectiveDialLevel` (dial.ts):
 * `auto` only when every workspace on the instance granted it.
 */
export const INSTANCE_WIDE_DIAL_ACTIONS: ReadonlySet<string> = new Set(['env_reset', 'env_delete', 'env_copy']);

/**
 * THE DELIBERATE EXCLUSIONS (D156 point 4): high-risk or irreversible writes the dial does NOT govern,
 * each with the reason, a statement about the code a reader can check. `dial-covers-irreversible.test.mjs`
 * requires every ungoverned leg (a) and leg (f) verb, and every ungoverned write whose name says it
 * deletes, discards, purges, resets, merges or revokes, to be listed here, and drops a stale entry.
 */
export const NOT_DIAL_GOVERNED: Readonly<Record<string, string>> = {
  mark_payment_advice_sent:
    'human-only (A18 US-A18.24): markPaymentAdviceSent (src/core/banking/pain001.ts) refuses every governed seat with person_only before any read; only a person knows that a supplier has the advice',
  mint_api_token:
    'human-only: mintApiToken refuses every governed seat (D264) with person_only before any read, so no agent ever runs or drafts it; a token holds only its minter\'s live rights, and revoke_api_token ends it',
  revoke_api_token:
    'human-only: revokeApiToken refuses every governed seat (D264) with person_only before any read, so no agent ever runs or drafts it; revoking only takes access away',
  // A46 K2 §3.4: the group right is a person's act; its name matches the egress net ("grant").
  group_grant_set:
    'human-only (A46 K2 §3.4): groupAction refuses every governed seat (an agent, token or plugin) with human_only, reason person_only, before any read, so no agent ever runs or drafts it; it writes one group_grant row, no row in any company, and revoke: true takes the right back',
  // M01 US-M01.10 (D278.7): an instance key is a person's act; its name matches the erasing net ("reset").
  instance_settings_reset:
    'human-only (M01 US-M01.10, D278.7): the instance door (src/core/instance/rights.ts) refuses every governed seat (an agent, token or plugin) a write with human_only, reason person_only, before any read, so no agent ever runs or drafts it; the instance is no workspace, so the seam has no dial to read; it writes one row to the instance change ledger and instance_settings_set puts the value back',
  // Lohn US-Q02.9 (D282, train critic M1, 21.12.2026): settling a wage claim is a person's judgment per claim. Governed
  // under post, an agent's call was drafted without running the verb (no prevalidate), and the approval replayed it as
  // the approving person, so the agent's payerConfirmed and reason were recorded as the person's.
  payroll_claim_settle:
    'human-only (Lohn US-Q02.9, D282): payrollClaimSettle (src/core/payroll/netClaims.ts) refuses every governed seat (an agent, token or plugin) with person_only before it reads the claim, so no agent ever runs or drafts it; an agent may only list the claims (list_payroll_net_claims), and reverse_entry on the settlement\'s entry re-opens its amount',
  payroll_wagetype_set:
    'human-only (Lohn L2, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and the next version or override corrects it',
  payroll_wagetype_retire:
    'human-only (Lohn L2, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and the next version or override corrects it',
  payroll_statutory_set:
    'human-only (Lohn L2, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and the next version or override corrects it',
  payroll_person_pay_set:
    'human-only (Lohn L3, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and a newer row corrects it',
  payroll_insurer_set:
    'human-only (Lohn L3, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and a newer row corrects it',
  payroll_year_open:
    'human-only (Lohn L3, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and a newer row corrects it',
  payroll_run_create:
    'human-only (Lohn L4, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and payroll_run_discard closes the draft',
  payroll_run_calculate:
    'human-only (Lohn L4, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and the next calculation is a new version of the draft',
  payroll_run_review:
    'human-only (Lohn L4, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and any later calculation asks for a new review',
  payroll_run_release:
    'human-only (Lohn L4, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it works only in a book switched to payroll in TILL, posts and pays nothing, and the release is a person\'s act (D282 point 9)',
  payroll_run_correct:
    'human-only (Lohn L4, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it works only in a book switched to payroll in TILL, posts and pays nothing, and makes a draft that payroll_run_discard closes',
  payroll_run_post:
    'human-only (Lohn L7, D282 point 9): planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it; it works only in a book switched to payroll in TILL, posts one entry through wage_journal_post, and payroll_run_reverse takes it back',
  payroll_run_reverse:
    'human-only (Lohn L7, D282 point 9): planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it; it works only in a book switched to payroll in TILL and posts the reversing entry of a run nobody was paid from',
  payroll_run_pay:
    'human-only (Lohn L7, D282 point 9): planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it; it works only in a book switched to payroll in TILL, writes one payment file and one entry through payroll_net_pay, and reverse_entry takes the payment back',
  payroll_year_choices_set:
    'human-only (Lohn L5, Q00 "Shadow payroll" point 1): planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it; it works only in a book switched to payroll in TILL, posts and pays nothing, and a newer row changes it back',
  payroll_run_discard:
    'human-only (Lohn L4, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and the versions of the draft stay readable',
  payroll_ytd_import:
    'human-only (Lohn L4, Q00 "Shadow payroll" point 1): a shadow-realm write; planGoverned refuses every governed seat with person_only before the dial is consulted, so no agent ever runs or drafts it and no Vorschlag would carry its values; it writes only the workspace\'s shadow payroll file, append-only, and a newer import replaces or withdraws the one it names',
  project_import_commit:
    'D239 pj-io-import-projects: creates DRAFT projects and service items through the same project_create and create_item an agent may call ungoverned; it seals nothing despite its name, posts nothing, and every draft it made is taken back by project_delete',
  time_import_commit:
    'D239 pj-io-import-time: writes OPEN time entries through the same guarded insert as time_log (which no dial governs either); it seals nothing despite its name, posts nothing, and every entry it made is taken back by time_delete while open',
  expense_line_delete:
    'D240 (sp-exp-line-delete): removes a line from a DRAFT claim only (a submitted or posted claim keeps its lines, a trigger enforces it); nothing was posted, paid or sent, and expense_line_upsert writes the line again',
  sales_order_close_remainder:
    'D235 W1 (US-D03.20): strikes the open remainder of an order with a required, recorded reason; it posts nothing, moves no stock and mints no document, and sales_order_update raises the quantity again under edit_after_confirm = remainder (D03 §11 names it for the owner\'s A24 dial, an open question for the W1 critic)',
  stock_repeat_close:
    'US-J02.8: ends a movement that repeats or, with reopen: true, opens it again; it moves no stock and posts nothing, and what was already booked stays',
  stock_request_close:
    'US-J02.7: ends a request for goods from another place or, with reopen: true, opens it again; it moves no stock and posts nothing, and what was already sent stays',
  mark_dunning_letter_posted:
    'human-only (D254 item 5): the engine refuses every governed seat with human_only before any read, so no agent ever runs or drafts it; only a person knows a reminder letter went into the post, and the record is append-only',
  config_apply:
    'human-only (G23, D230): the engine refuses every governed seat and the system actor (human_only, reason person_only), so no agent ever runs or drafts it; an agent sets a package up through the per-item calls config_diff lists, each governed as by hand',
  grant_rule_autobook:
    'human-only (N04, D183): the engine refuses every governed seat with human_only under every dial, as a call and as a proposal, so no agent ever runs or drafts it; the only drafted form is the system offer a person approves. It is undone by revoke_rule_autobook',
  set_rule_autobook_ceiling:
    'human-only (owner, 26.12.2026): the engine refuses every governed seat with human_only under every dial, as a call and as a proposal: how much a rule may book alone is a person\'s word. It goes back by the same act with the old amount',
  switch_on_restored_autobook:
    'human-only (G04 item 18): the engine refuses every governed seat with human_only, so no agent ever runs it; it is undone by revoke_rule_autobook',
  apply_restored_agent_powers:
    'human-only (G04 item 18): the engine refuses every governed seat, a released Vorschlag, a rule and a plugin with human_only; each choice runs the verb of its kind, which refuses for itself',
  leave_restored_agent_powers_off:
    'human-only (G04 item 18): the engine refuses every governed seat with human_only; it switches nothing, it only takes what stays off from the list a person reads after a restore',
  reopen_restored_agent_powers:
    'human-only (G04 item 18): the engine refuses every governed seat, a released Vorschlag, a rule and a plugin with human_only; it switches nothing, it puts a right back into the list a person reads after a restore',
  revoke_rule_autobook:
    'the stop direction (N04, D183): it only stops a rule booking on its own and keeps the grant row; nothing posted moves, and the way back is a new grant, which is human-only',
  restore_backup:
    'pre-workspace: it takes no workspaceId, so the transport seam has no tenant whose dial it could read, and it only ever creates a brand-new workspace (never overwrites one); without confirmed:true it returns a plan and writes nothing',
  implementation_signoff_record:
    'spec law (G20 P8): a sign-off is never draftable; the engine refuses the agent seat with signoff_needs_human rather than staging it',
  vendor_portal_revoke:
    'the stop direction: it ends outside access and keeps the grant row (the revDSG trail); access comes back only through a new vendor_portal_grant, which is governed under share',
  sync_publish_disable:
    'the egress stop button: it stops publishing and keeps the published rows; publishing resumes only through sync_publish_enable, which is governed under share',
  portal_grant_revoke:
    'the stop direction for a customer grant: the row is never deleted, and a new grant is a fresh act',
  // D157 (owner decision 3): preparing a draft link is free for the agent; sending it waits for you.
  portal_grant_create:
    'a draft link opens nothing until portal_grant_send, which stays governed: the grant is minted as a draft (minted_draft = 1, no sent_at), its token resolves to grant_denied, and kind is not an input, so a caller cannot mint a vendor grant that is live at mint',
  folders_delete:
    'deletes only an EMPTY folder (folder_not_empty otherwise, never a cascade), which folders_upsert recreates exactly',
  delete_saved_view:
    'a display preference: a view mints no state and holds no history',
  // D178 point 7: the name says reset, the act is the caller's own look returning to its default.
  prefs_reset:
    'a per-person display preference (ui-state): it removes only the calling seat\'s own stored value, never another person\'s, and prefs_set puts it back',
  // D303: the person's own «Zurück auf Standard» on the Insights board; every governed seat is refused (insightsSeatRefusal).
  insights_board_reset:
    'the person\'s own Insights board returns to the starter board: a governed seat is refused (pref_not_yours), it removes only that person\'s stored board (a view preference, no record), and adding the charts again restores it',
  // turnover-2: the same act on the Umsatz board; a governed seat is refused (turnoverSeatRefusal).
  turnover_board_reset:
    'the person\'s own arrangement of the Umsatz page returns to the drafted one: a governed seat is refused (pref_not_yours), it removes only that person\'s stored view (no record), and turnover_board_restore puts it back',
  clear_diagnostics:
    'the local error journal kept for bug reports, not a business record; written reports are kept',
  capture_discard:
    'a terminal flag on a capture, not a delete: the E00 document survives, and re-uploading the same bytes recovers it',
  accrual_discard:
    'retires an unposted draft; the row stays on record as discarded with its reason',
  inventory_valuation_discard:
    'retires an unposted draft; the run stays on record as discarded with its lines and its reason',
  provision_discard:
    'retires an unposted draft; the row stays on record as discarded with its reason',
  // D156 critic F2: the writes whose name says they send, transmit, publish, export, connect, grant,
  // sync or open a portal, and that stay ungoverned, each for a reason about what leaves the machine.
  export_workspace:
    'writes an export bundle to a local directory on this machine; nothing is transmitted',
  receipts_export:
    'writes the receipts of a period into a local folder on this machine; nothing is transmitted',
  payroll_handoff_export:
    'writes a local CSV or JSON file for the payroll provider; TILL transmits nothing, a person hands it over',
  portal_resolve:
    'the verb the outside token holder calls: pre-workspace (no workspaceId, the token names the grant), so the seam has no dial to read; it only reads what a governed grant already opened',
  ebill_prepare:
    'writes the eBill payload and its PDF to local storage only; nothing leaves until ebill_transmit, which is governed under send',
  set_ebill_config:
    "records the workspace's own eBill biller id, a local setting naming who sends, never who is paid (the QR IBAN is set_creditor_profile, governed under pay)",
  // D158: the writes the widened sweep surfaced (a seal, lock, commit, issue, close, finalise or post
  // in the name) that stay ungoverned, each for a reason about what the verb does in the code.
  capture_commit:
    'turns a reviewed capture into a DRAFT vendor bill or expense line and books nothing; the booking is post_vendor_bill or expense_claim_approve, both governed under post',
  files_upload_commit:
    'finishes a chunked upload into a NEW file and changes nothing that already exists; removing the file again is files_delete, governed under erase',
  po_close_short:
    'waives the open remainder of a sent or received purchase order: nothing is booked or sent to the supplier, the order keeps its rows, and a waived quantity is ordered again on a new purchase order. It also ends three-way matching for the order: match_bill needs a sent or received order, so a received line still unbilled can no longer be matched (its bill is still posted and paid through the governed verbs)',
  requisition_close:
    'settles an internal purchase request once it was converted: nothing is booked or sent, and the purchase orders it produced are untouched; new demand is a new requisition',
  // D236 Einkauf (A55 supplier returns): the close of a sent return.
  supplier_return_close:
    'marks a sent or credited supplier return as done: nothing is booked, moved or sent, the goods and the linked credits stay as they are, and supplier_return_reopen takes the close back',
  // D158 critic round 1: the leg (b) writes the widened population surfaced that stay ungoverned.
  accrual_update:
    'changes an unposted DRAFT and books nothing; the booking is accrual_post, governed under post, whose Vorschlag pins the draft\'s content',
  provision_update:
    'changes an unposted DRAFT and books nothing; the booking is provision_post, governed under post, whose Vorschlag pins the draft\'s content',
  closing_assign:
    'plans who does a closing step and by when; it settles no step, locks and books nothing, and every change is one more row beside the older ones',
  save_opening_draft:
    'keeps a half-typed opening position and books nothing; no report reads it, a save over another version is refused, and set_opening_balances, which books it, stays governed',
  accrual_create:
    'saves an unposted DRAFT and books nothing; the booking is accrual_post, governed under post, and a draft is retired with accrual_discard',
  provision_create:
    'saves an unposted DRAFT and books nothing; the booking is provision_post, governed under post, and a draft is retired with provision_discard',
  retainer_close:
    'ends a mandate (OR 404 Abs. 1 makes it terminable at any time) and books nothing; without skipFinal it refuses while a closed period is unbilled, and a skipped period can still be billed on an ordinary invoice',
  // D160.5: the stop button of the plugin family, whose start directions are governed above
  // (`uninstall_plugin` is governed too since D161.1: it removes the install for good).
  disable_plugin:
    'the stop direction for third-party code: it sweeps the plugin\'s registrations and stops its sandbox, keeping the manifest and grants; starting it again is enable_plugin, governed under plugin-install',
  // D161: the two human-only writes. Neither drafts, because a drafted approval or dial grant would be
  // approved by the same person it asks; the engine refuses the governed seat on the ACTOR for both.
  approve_drafted_action:
    'human-only: approveDraftedAction refuses every governed seat with cannot_self_approve before it reads the row, and A24 step 0 denies the governed seat manage_agent_dial; an approval is the human act a Vorschlag waits for, so drafting one would ask the same person twice. D196: the owner\'s live grant agent.decide_proposals = decide lets the seat approve itself (never drafted, never with allowFuture), each decision recorded with the grant. D209: so does the owner\'s word on one Vorschlag (ownerWord, under the human-only setting agent.approve_on_owner_word), recorded with the quote',
  set_agent_dial:
    'human-only: setAgentDial refuses every governed seat with cannot_self_grant, writeDialLevel throws for one, and A24 step 0 denies the governed seat manage_agent_dial; a dial grant is the human act that decides what drafts, so it cannot itself be a draft',
  // N01: the batch approval is the single approval many times, human-only for the same reason.
  approve_drafted_actions:
    'human-only: approveDraftedActions refuses every governed seat with cannot_self_approve before it reads a row, A24 step 0 denies the governed seat manage_agent_dial, and every id is then one approve_drafted_action through the transport seam (D196: under the owner\'s live grant decide, each id meets that grant again)',
  // N01: the three DISPATCHERS. Drafting the batch as one Vorschlag would hide its items from the person;
  // instead every item is the single verb itself, dispatched through the transport seam (`governedRun`),
  // where the dial governs it: under ask each item is its own Vorschlag (D182 §4).
  book_bank_lines:
    'dispatch: every item is one book_bank_line run through the transport seam under the caller\'s seat, governed by the dial per item (under ask each item is its own Vorschlag), never as a batch',
  post_entries:
    'dispatch: every item is one post_entry run through the transport seam under the caller\'s seat, governed by the dial per item (under ask each item is its own Vorschlag), never as a batch',
  undo_bookings:
    'dispatch: every item is one reverse_entry or reopen_bank_line run through the transport seam under the caller\'s seat, governed by the dial per item (under ask each item is its own Vorschlag), never as a batch',
  call_tool:
    'dispatch: the named verb runs through the transport seam under the caller\'s seat, governed by the dial exactly as a direct call of that verb; call_tool refuses the verbs that keep their own door',
  shop_connect_shopify:
    'human-only (P00, D229): the engine refuses every governed seat and the system actor (human_only, reason person_only) before anything runs, so no agent ever runs or drafts it; the credentials are pasted by a person on a one-time page',
  shop_push:
    'human-only (P00, D229): the engine refuses every governed seat and the system actor (human_only, reason person_only) before anything runs; an agent runs shop_push_preview and a person pushes with its digest and a reason',
  shop_collection_delete:
    "a module record (P00): deleting a rule collection removes TILL's definition only; the collection in the shop stays as it is, nothing in the books moves, and shop_collection_upsert makes it again",
  shop_disconnect:
    'the stop direction (P00, D229): it deletes the shop credential and stops every call to the store; nothing in the books moves, and the way back is a new shop_connect_shopify, which is human-only',
};

/**
 * D156 point 5: the verbs whose own confirm step an APPROVED draft satisfies. Approving a Vorschlag is
 * the human confirmation these verbs ask for (P8), so the approval replay sets the field to `true`
 * (`approveDraftedAction`); without it an approved `env_delete` drafted with no `confirmed` would
 * replay as a plan and be marked executed while nothing happened, and an approved `gl_archive_purge`
 * would fail `needs_confirmation`. The stored payload is untouched. An AGENT passing the field itself
 * changes nothing: the dial drafts the call first (asserted in `dial-covers-irreversible.test.mjs`).
 */
export const APPROVAL_CONFIRMS_FIELD: Readonly<Record<string, string>> = {
  files_delete: 'confirmed',
  discard_testmandant: 'confirmed',
  discard_orphan_testmandant: 'confirmed',
  discard_demo_workspace: 'confirmed',
  gl_archive_purge: 'confirmed',
  env_reset: 'confirmed',
  env_delete: 'confirmed',
  env_copy: 'confirmed',
  implementation_project_close: 'confirmed',
  migration_close_plan: 'confirmed',
  // D158 critic round 1: abandoning a plan is governed (under erase since 11.10.2026), and the approval
  // is its confirm.
  migration_abandon_plan: 'confirmed',
  // The governed verbs that carried a confirm step before D156 (coordinator follow-up, 10.10.2026).
  // Each flag is the P8 "a person said yes on this occasion" step, which the approval is: an agent
  // drafting `wage_journal_post` without `confirm` was approved, replayed as a PREVIEW and marked
  // executed while nothing posted; `migration_rollback_step` and `confirm_statement_gap` failed
  // `needs_confirmation` after the human had approved.
  send_invoice: 'confirmed',
  sales_order_send: 'confirmed',
  delivery_note_notify: 'confirmed',
  po_mail: 'confirmed',
  issue_dunning_run: 'confirmed',
  send_dunning_run: 'confirmed',
  apply_qr_match: 'confirmed',
  override_qr_match: 'confirmed',
  mark_batch_paid: 'confirmation',
  payment_batch_transmit: 'confirm',
  confirm_statement_gap: 'confirmed',
  revoke_statement_gap_confirmation: 'confirmed',
  wage_journal_post: 'confirm',
  payroll_settlement_post: 'confirm',
  payroll_accrual_post: 'confirm',
  // Q02 (D242): an agent drafts the preview; the person's approval is the confirm.
  payroll_net_pay: 'confirm',
  payroll_advance_post: 'confirm',
  expense_claim_approve: 'confirm',
  expense_claim_reimburse: 'confirm',
  expense_claim_approve_many: 'confirm',
  expense_advance_pay: 'confirm',
  expense_debt_settle: 'confirm',
  migration_rollback_step: 'confirmed',
  // D234 W4 (US-A12.24): an end before the minimum term answers needs_confirmation and is never refused
  // (OR Art. 404); the person approving the drafted end is that confirmation.
  end_recurring_schedule: 'confirm',
  // D156 critic F2. bank_channel_connect's OTHER flag, `confirmBankKeys` (with the hashes compared
  // against the bank's paper letter), is not set: it replays exactly as drafted, on the card.
  portal_grant_send: 'confirmed',
  ebill_transmit: 'confirmed',
  sign_requests_send: 'confirmed',
  bank_channel_connect: 'confirm',
  // D161: the two newly governed verbs that carry a confirm step. Without the field an approved
  // `bank_channel_disconnect` replays into `needs_confirmation` (its dial check reads the workspace's
  // `posting_auto_issue`, not the agent dial), and an approved discard of a GENERATED payment run
  // refuses `confirmation_required`.
  bank_channel_disconnect: 'confirm',
  discard_payment_batch: 'confirmation',
  // D237 (kr-pay-item-remove): taking a bill out of a GENERATED run voids its file; the approval is that yes,
  // exactly as for the discard it performs.
  remove_payment_batch_item: 'confirmation',
};

/**
 * D213 P4a: the dial-governed verbs a governed seat never RUNS on its own call, at any dial: the verb refuses it
 * (the code named here) unless the call is the replay of a decision the owner took on that very Vorschlag, by the
 * standing grant or in their own words (`decisionReplayCovers` in `decisionGrant.ts`). `explain_permission` reads
 * this list, so its answer for the dial at `auto` is the engine's.
 */
export const OWN_CALL_REFUSED: Readonly<Record<string, string>> = {
  set_settlement_event_ignored: 'person_decides',
  state_settlement_reading: 'person_decides',
  answer_settlement_rows: 'person_decides',
  answer_settlement_sale: 'person_decides',
  state_settlement_numbers: 'person_decides',
  state_settlement_pair: 'person_decides',
  book_settlement_sales: 'person_decides',
  resolve_settlement_event: 'human_only',
  // US-A11.36: it writes a setting only a person changes.
  set_invoice_account: 'human_only',
  // D343: an agent may ask for a higher credit limit; only a person agrees to it.
  contacts_decide_credit_limit: 'agent_cannot_approve',
};

/**
 * The governed verbs with a confirm-like input the approval deliberately does NOT set, each with the
 * reason. `dial-covers-irreversible.test.mjs` requires every governed verb with such a field to sit in
 * exactly one of the two maps.
 */
export const APPROVAL_CONFIRM_NOT_SET: Readonly<Record<string, string>> = {
  // D237 (kr-pay-debit-ccy): approving never ADDS the bank-conversion confirmation the agent did not propose.
  create_payment_batch:
    'confirmConversion is never set by the approval: a run in another currency than its debit account refuses debit_currency_mismatch at draft time unless the agent drafted the confirmation, which the card then shows; the approving person replays the payload as drafted',
  // D237 (kr-ven-iban-approve): `confirm` is the decision itself (true confirms, false turns the IBAN down), never a
  // safety acknowledgement, and `iban` names the IBAN decided; both ride the drafted payload the card shows.
  confirm_creditor_iban:
    'confirm is the decision (confirm or turn down the waiting IBAN) and is never set by the approval: it rides the drafted payload with the iban it names, the card shows both, and the approving person runs it as their own (a governed seat executing it is refused person_only)',
  // D237 (kr-dup-bill): approving never ADDS the duplicate confirmation the agent did not propose.
  ic_document_reject:
    'confirmDuplicate is never set by the approval: under group.ic_duplicate_check = refuse a bill with the number and sum of the partner\'s invoice and, under every setting, a paper of the invoice filed on another record make the approval refuse possible_duplicate, and the flag is on the card only when the proposal says in so many words that it is to be sent back all the same',
  record_expense:
    'confirmDuplicate is never set by the approval: under bills.duplicate_check = refuse a bill whose number the supplier already used refuses when the approval books it (the draft does not ask), and the flag is on the card only when the agent drafted it; the approving person replays the payload as drafted',
  // A43 §2 (re-critic round 2, L1): approving never ADDS an id-change confirmation the agent did not propose.
  set_settlement_table_mapping:
    'confirmIdChange is never set by the approval: a save that changes the id derivation while events are booked refuses event_id_derivation_changed at draft time unless the agent drafts confirmIdChange itself, so the card shows the flag in the payload and the consequence names the double-booking risk; the approving person runs it (a governed seat executing it is refused person_decides)',
  // D206 (security review, 16.11.2026): approving never ADDS an edge-day answer the agent did not propose.
  import_settlement:
    'confirmEdgeDays and fileDays are never set by the approval: confirmEdgeDays names the days a person says are complete and fileDays the first and last day of the whole file (which days count as edges), so either takes effect only when the drafted payload carries it and the card shows it; the approving person replays it as their own answer (audited confirm_edge_day, and file_days_inner for a document day fileDays says is not an edge), and a governed seat executing it is refused person_decides',
  // D00 US-D00.25: approving never ADDS the yes to overwriting a later change of the field.
  item_history_restore:
    'confirmChanged is never set by the approval: it is the yes to overwriting a value the field was given after the entry and names the newest entry the agent was shown (latestEntryId), so it takes effect only when the drafted payload carries it and nothing moved since; the card shows the value now and the value to come. A change after the draft voids the Vorschlag, and a yes that names another entry is refused history_field_changed with nothing written',
  go_productive:
    'confirmedName is a type-to-confirm against the legal name, not a flag: the approval replays the name the agent drafted, so the card shows it and a wrong one refuses confirm_name_mismatch rather than promoting',
};

/**
 * INPUT-KEYED DIAL RULES (G22, non-author critic 2026-09-09): a verb whose consequence depends on
 * its INPUT and not only on its name. `checklist_item_complete` records a routine sign-off on most
 * items, but with `evidence.kind === 'filed_attestation'` (the `eportal_filed` item) it records the
 * statutory "filed in the ESTV ePortal" claim, the same claim `vat_mark_filed` acts on. Governing
 * the whole verb by name would draft the agent's OWN verb items (`vat_return_computed`,
 * `ech0217_exported`, the ones the template hands to the agent) under a strong-default ask, so the
 * rule keys on the input and resolves to the SAME capability as `vat_mark_filed` (`vat-file`, D103
 * strong-default ask). `dialCapabilityForCall` is the ONE resolver the transport seam and the hub
 * read; the name-keyed map stays the closed §H-ENUM for every consumer that lists governed verbs.
 */
export interface InputKeyedDialRule {
  /** The registry verb name. */
  readonly action: string;
  /** The governing dial capability when `when` holds (one of A26's `DIAL_CAPABILITIES`). */
  readonly capability: string;
  /** The input predicate; a false answer leaves the call ungoverned, exactly as before. */
  readonly when: (input: Readonly<Record<string, unknown>>) => boolean;
  /**
   * Critic round 3 (N2): a predicate read against the BOOK, for a verb whose consequence depends on
   * what the workspace holds rather than on its input. Only the transport seam evaluates it.
   */
  readonly whenBook?: (ctx: WorkspaceContext, input: Readonly<Record<string, unknown>>) => boolean;
  /**
   * Which inputs `whenBook` can govern at all, for a verb whose other inputs are always free. A caller without a book
   * fails closed on these inputs only; absent, on the whole verb.
   */
  readonly whenBookNeeds?: (input: Readonly<Record<string, unknown>>) => boolean;
  /** One sentence for the reader: why this input is the governed one. */
  readonly why: string;
}

/** A lot as the book holds it now, for the rules on freeing its goods. */
function lotRow(ctx: WorkspaceContext, lotId: unknown): { status: string; expiry: string | null } | undefined {
  if (typeof lotId !== 'string') return undefined;
  return ctx.store.db.prepare('SELECT status, substr(expiry_date, 1, 10) AS expiry FROM lot WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, lotId) as
    | { status: string; expiry: string | null }
    | undefined;
}

/** The last day a `lot_update` names, null when it takes the day away, undefined when it leaves it. */
function patchedExpiry(input: Readonly<Record<string, unknown>>): unknown {
  const patch = input.patch;
  return typeof patch === 'object' && patch !== null ? (patch as Record<string, unknown>).expiryDate : undefined;
}

const agreedIsBinding = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, 'sales_orders.call_off') === 'on' && getSetting<string>(ctx, 'sales_orders.call_off_over') === 'refuse';

/** The ask for one exception from `stock.oversell` = refuse, complete with its reason (D01 §13). */
function asksMoreThanFree(input: Readonly<Record<string, unknown>>): boolean {
  return typeof input.salesOrderId === 'string' && input.allowMoreThanFree === true && saysWhy(input);
}

/** The same ask from `sales_orders.call_off_over` = refuse (D03 US-D03.43), on a call-off and on a later change of its order. */
function asksMoreThanAgreed(input: Readonly<Record<string, unknown>>): boolean {
  return (typeof input.salesOrderId === 'string' || typeof input.agreementId === 'string') && input.allowMoreThanAgreed === true && saysWhy(input);
}

function saysWhy(input: Readonly<Record<string, unknown>>): boolean {
  if (typeof input.overrideReason !== 'string') return false;
  const reason = input.overrideReason.trim();
  return reason.length > 0 && reason.length <= 500;
}

/**
 * The `update_recurring_schedule` patch keys that decide WHICH invoices an auto-issuing schedule issues,
 * to whom, or when (D141.2 and the critic's F3). `autoIssue: true` is governed beside them.
 */
export const RECURRING_GOVERNED_PATCH_KEYS: readonly string[] = [
  'contactId',
  'lines',
  'templateDocumentId',
  'currency',
  'interval',
  'customDays',
  'anchorDate',
  'endDate',
  'maxOccurrences',
  // D234 W2: the billing timing and the series shape decide which period an invoice bills and when; the index
  // clause decides a later price (review finding 2).
  'billingTiming',
  'intervalCount',
  'monthlyRule',
  'indexation',
  'indexDate',
  'indexPercentBp',
  'indexBothWays',
  // D234 W5: how many periods one invoice bills ahead, so its amount.
  'prebillPeriods',
];

/** Does the call change what a code that exists does to a booking? A new code is named by nothing yet, a label decides nothing. */
function changesHowACodeTaxes(ctx: WorkspaceContext, input: Readonly<Record<string, unknown>>): boolean {
  const { code, rateBp } = input;
  if (typeof code !== 'string') return false;
  const now = ctx.store.db.prepare('SELECT kind, rate_bp, esa_form_line, valid_from FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, code) as
    | { kind: string; rate_bp: number; esa_form_line: string | null; valid_from: string | null }
    | undefined;
  if (now === undefined) return false;
  const taxes = input.kind !== now.kind || rateBp !== now.rate_bp || input.formLine !== (now.esa_form_line ?? '');
  // What the engine refuses anyway gets its answer at once, not a proposal that can never go through.
  if (!Number.isInteger(rateBp) || Number(rateBp) < 0 || Number(rateBp) > 10000 || (taxes && isReferencedByPostedLine(ctx, code))) return false;
  const day = input.validFrom === undefined ? now.valid_from : input.validFrom === '' ? null : input.validFrom;
  return taxes || day !== now.valid_from;
}

function isArchivedCode(ctx: WorkspaceContext, code: unknown): boolean {
  return typeof code === 'string' && ctx.store.db.prepare('SELECT 1 FROM tax_code WHERE workspace_id = ? AND code = ? AND active = 0').get(ctx.workspaceId, code) !== undefined;
}

/** What the scheduler books or drafts from with a VAT code in it, and which rows still run. `test/agent/dial-covers-standing-orders.test.mjs` compares the names. */
export const STANDING_ORDERS_WITH_A_CODE: Readonly<Record<string, string>> = {
  bill_series: "status != 'ended'",
  recurring_schedule: "status != 'ended'",
  retainer: "status != 'ended'",
  vorlage_schedule: "status = 'active'",
  settlement_source: '1 = 1',
  rule_autobook_grant: 'revoked_at IS NULL',
  // The two shipped rules only start a checklist; a rule that books names the code in its input.
  automation_rule: "enabled = 1 AND archived = 0 AND action_input LIKE '%axCode%'",
};
function booksByItself(ctx: WorkspaceContext): boolean {
  return Object.entries(STANDING_ORDERS_WITH_A_CODE).some(([table, runs]) => ctx.store.db.prepare(`SELECT 1 FROM ${table} WHERE workspace_id = ? AND ${runs} LIMIT 1`).get(ctx.workspaceId) !== undefined);
}

export const INPUT_KEYED_DIAL_RULES: ReadonlyArray<InputKeyedDialRule> = [
  // Critic round 3 (N2): resetting a slot a person SAVED text for deletes that text, and the only way
  // back is saving it again through the governed dispatch_text_upsert. A slot with no saved text changes
  // nothing. So the reset drafts under `customize` exactly when the book holds a saved row: the input
  // cannot say, the book can (`whenBook`); the input-only answer is free.
  {
    action: 'dispatch_text_reset',
    capability: 'customize',
    when: () => false,
    whenBook: (ctx, input) =>
      typeof input.documentKind === 'string' &&
      typeof input.locale === 'string' &&
      ctx.store.db
        .prepare('SELECT 1 AS present FROM dispatch_texts WHERE workspace_id = ? AND document_kind = ? AND locale = ?')
        .get(ctx.workspaceId, input.documentKind, input.locale) !== undefined,
    why: 'Resetting a slot a person saved text for deletes that text, and getting it back means saving it again through the governed dispatch_text_upsert; a slot with no saved text changes nothing and stays free.',
  },
  {
    action: 'checklist_item_complete',
    capability: 'vat-file',
    when: (input) => {
      const evidence = input.evidence;
      return typeof evidence === 'object' && evidence !== null && (evidence as { kind?: unknown }).kind === 'filed_attestation';
    },
    why: 'The ePortal attestation is the statutory filing claim vat_mark_filed acts on; an agent may draft it for the owner, never record it alone.',
  },
  {
    action: 'checklist_item_complete',
    capability: 'post',
    when: (input) => {
      const evidence = input.evidence;
      const kind = typeof evidence === 'object' && evidence !== null ? (evidence as { kind?: unknown }).kind : undefined;
      return kind === 'statements_signoff' || kind === 'gv_attestation';
    },
    why: 'The statements sign-off and the GV attestation put a person behind the year\'s figures (G22 §10.1, the close templates); an agent drafts them at the post tier for the owner, never records them alone.',
  },

  // --- A39, the bank inbox (spec A39 §0.1 D-A39.4), one appended block -----------------------------
  // `book_bank_line`'s consequence depends on its TARGET, so it is keyed on the input: booking a line to
  // accounts or matching an existing entry is `post`, settling an open item or a payment run is `pay`.
  // The two single-capability A39 writes sit in the name map above.
  {
    action: 'book_bank_line',
    capability: 'post',
    when: (input) => {
      const t = input.target;
      const kind = typeof t === 'object' && t !== null ? (t as { kind?: unknown }).kind : undefined;
      // D175: a `rule` target is expanded into an `accounts` booking, so it rides the same tier.
      return typeof input.bankTxnId === 'string' && (kind === 'accounts' || kind === 'existing_entry' || kind === 'rule');
    },
    why: 'Booking a bank line to accounts (directly or by a Buchungsregel) or matching it to an existing entry puts a posting behind a bank fact; an agent drafts it at the post tier.',
  },
  {
    action: 'book_bank_line',
    capability: 'pay',
    when: (input) => {
      const t = input.target;
      const kind = typeof t === 'object' && t !== null ? (t as { kind?: unknown }).kind : undefined;
      // D178 E3: a contact booking (a Guthaben or an Anzahlung) and a Spesen reimbursement settle with a party too.
      return typeof input.bankTxnId === 'string' && (kind === 'open_item' || kind === 'payment_batch' || kind === 'contact' || kind === 'expense_claims');
    },
    why: 'Settling an invoice, a vendor bill, a payment run, a contact\'s Guthaben or Anzahlung, or expense claims from a bank line moves money between parties; an agent drafts it at the pay tier.',
  },
  // Security review (D178 E3): a contact booking that states how a refund treats the receipt VAT
  // (`target.refundVat`) can change a filed figure, so an agent drafts it at the vat-file tier too.
  {
    action: 'book_bank_line',
    capability: 'vat-file',
    when: (input) => {
      const t = input.target;
      return typeof input.bankTxnId === 'string' && typeof t === 'object' && t !== null && (t as { kind?: unknown }).kind === 'contact' && (t as { refundVat?: unknown }).refundVat !== undefined;
    },
    why: 'Stating how a refund of a prepayment treats its declared VAT can change a filed MWST figure; an agent drafts it at the vat-file tier.',
  },

  // D213 R9 (owner, 20.11.2026): an agent's `set_settlement_source` that names the token by REFERENCE
  // (`feedTokenRef`, the R2 engine half) is drafted under `post`, so a person approves where money facts come
  // from; the approval replays as that person, who meets the R2 reference rules (a foreign reference is the
  // owner's). Every other call of the verb stays ungoverned on purpose: a literal token is refused
  // `secret_as_argument` before anything is stored, and a call without a token answers the one-time paste link.
  {
    action: 'set_settlement_source',
    capability: 'post',
    when: (input) => typeof input.feedTokenRef === 'string' && input.feedTokenRef.length > 0,
    why: 'Saving a settlement source with a token reference decides where money facts come from and which vault entry TILL reads at every pull; an agent drafts it for a person, who saves it.',
  },

  // --- The governance check of 28.09.2026, one appended block --------------------------------------
  // `transition_document` is A10's engine verb: `issue_invoice` and `issue_credit_note` are wrappers
  // over its `to: 'issued'` edge, so governing the wrappers by name while the engine verb stayed open
  // let an agent issue an invoice with no Vorschlag by naming the engine. Its `to: 'cancelled'` edge
  // reverses the posted entry. Keyed on the input because the other edges (sent, accepted, declined,
  // confirmed, and the quote verbs' own transitions) mint nothing. Issuing or cancelling a quote or an
  // order drafts too, which over-governs a non-posting edge in exchange for needing no row read here.
  {
    action: 'transition_document',
    capability: 'issue',
    when: (input) => typeof input.documentId === 'string' && input.to === 'issued',
    why: 'Issuing freezes the document, consumes its number and posts it; issue_invoice is a wrapper over this edge, so it drafts at the same tier.',
  },
  {
    action: 'transition_document',
    capability: 'post',
    when: (input) => typeof input.documentId === 'string' && input.to === 'cancelled',
    why: 'Cancelling an issued invoice or credit note posts its reversing entry; an agent drafts it at the post tier.',
  },
  {
    action: 'transition_document',
    capability: 'cancel',
    when: (input) => typeof input.documentId === 'string' && input.to === 'cancelled',
    why: 'Cancelling takes back what issuing booked; an agent does that alone only where its level for cancelling says so.',
  },
  ...[
    { action: 'container_keep', why: 'Taking a kept deposit back reverses its booking.' },
    { action: 'stock_repeat_book', why: 'Taking a booked day back moves the goods back.' },
    { action: 'stock_request_send', why: 'Taking a shipment back moves the goods back.' },
  ].map((act) => ({
    ...act,
    capability: 'cancel',
    when: () => false,
    whenBookNeeds: (input: Readonly<Record<string, unknown>>) => input.takeBack === true,
    whenBook: (_ctx: WorkspaceContext, input: Readonly<Record<string, unknown>>) => input.takeBack === true,
  })),
  ...['discard_payment_batch', 'remove_payment_batch_item'].map((action) => ({
    action,
    capability: 'cancel',
    when: () => false,
    whenBook: (ctx: WorkspaceContext, input: Readonly<Record<string, unknown>>) => typeof input.batchId === 'string' && setOffsOfRun(ctx, input.batchId).some(setOffStands),
    why: 'The payment run set a credit note off, and dropping it takes that back.',
  })),
  // Critic B1 (claude/rmap-land): `quotes_accept` is governed under `issue` (D161), and the quote's
  // `accepted` edge of the engine verb reaches the same binding status (the verb now routes it through
  // `acceptQuote`), so naming the engine verb must draft at the same tier. Only a quote has the edge.
  {
    action: 'transition_document',
    capability: 'issue',
    when: (input) => typeof input.documentId === 'string' && input.to === 'accepted',
    why: 'Accepting a quote makes it binding for both sides (OR Art. 1 and 3); quotes_accept is a wrapper over this edge, so it drafts at the same tier.',
  },
  // A12: an auto-issuing schedule issues invoices on every tick, INTERNALLY, as its author (the invoker
  // dispatch never meets the dial). Measured 28.09.2026: an agent created one with `autoIssue: true`,
  // ran `run_due_recurring`, and two numbered invoices posted with no Vorschlag. So the schedule is
  // governed where it is authored: turning auto-issue on, or changing WHAT an auto-issuing schedule
  // issues and to whom, drafts under `issue` (owner decision, 28.09.2026). The approval replays as the
  // human approver (P3), so an auto-issuing schedule always has a human behind it. A draft-only
  // schedule stays free for the agent: its tick makes review drafts, which mint nothing.
  {
    action: 'create_recurring_schedule',
    capability: 'issue',
    when: (input) => typeof input.interval === 'string' && input.autoIssue === true,
    why: 'An auto-issuing schedule issues and posts an invoice on every tick with no further confirmation; an agent drafts it for the owner.',
  },
  // US-A12.29: letting a Serie mail its invoices is a sending decision of its own beside the issuing. What an agent changes on such a
  // Serie needs no rule here: an invoice that differs from the last one a person sent waits for a person.
  {
    action: 'create_recurring_schedule',
    capability: 'send',
    when: (input) => input.autoSend === true,
    why: 'A schedule that sends by itself mails invoices with no further confirmation; an agent drafts it for the owner.',
  },
  {
    action: 'update_recurring_schedule',
    capability: 'send',
    when: (input) => (input.patch as Record<string, unknown> | null | undefined)?.autoSend === true,
    why: 'Letting a schedule send by itself mails invoices with no further confirmation; an agent drafts it for the owner.',
  },
  {
    action: 'update_recurring_schedule',
    capability: 'issue',
    when: (input) => {
      const patch = input.patch;
      if (typeof input.scheduleId !== 'string' || typeof patch !== 'object' || patch === null) return false;
      const p = patch as Record<string, unknown>;
      // Without the row, a template change cannot tell an auto-issuing schedule from a draft-only one,
      // so every template change drafts: redirecting a human's auto-issuing schedule to another
      // customer or price would otherwise issue on the next tick with no Vorschlag. The CADENCE keys
      // join (non-author critic F3, owner decision 28.09.2026): retiming a human's auto-issuing
      // schedule to `customDays: 1` from today issued a not-yet-due invoice at once and one a day
      // after. Payment terms (`dueDays`, `dueDaysRule`), the name, the notes and the customer reference decide no invoice and stay free.
      // D234 W2: an introductory price, one-off lines and a confirmed index change what the tick bills.
      // A withdrawn or a dated change moves a price too (review finding 2).
      if (
        input.introductory !== undefined ||
        input.nextOnly !== undefined ||
        input.oneOffOpen !== undefined ||
        input.confirmIndex !== undefined ||
        input.cancelPendingChange === true ||
        input.effectiveFrom !== undefined
      ) {
        return true;
      }
      return p.autoIssue === true || RECURRING_GOVERNED_PATCH_KEYS.some((k) => k in p);
    },
    why: 'Turning auto-issue on, or changing what a schedule issues, to whom, or when, decides invoices the tick will issue unattended; an agent drafts it for the owner.',
  },
  // D234 W2 (review finding 1): a pause is a free stop button, but a pause with `resumeOn` schedules a resume,
  // which bills the missed periods, so it drafts under the dial `resume_recurring_schedule` has (`issue`).
  {
    action: 'pause_recurring_schedule',
    capability: 'issue',
    when: (input) => input.resumeOn !== undefined && input.resumeOn !== null,
    why: 'A pause with a resume day starts the schedule again by itself on that day, billing the periods that fell due; that is a resume, so an agent drafts it for the owner.',
  },
  // A paused recurring supplier bill books again once it runs on; stopping it stays the agent's free stop button. Anything
  // but a plain `true` drafts, so an input the verb would refuse never passes as a stop.
  {
    action: 'pause_bill_series',
    capability: 'post',
    when: (input) => typeof input.billSeriesId === 'string' && input.pause !== true,
    why: 'Resuming a recurring supplier bill starts its bills again, posted and unattended when the settings say so; an agent drafts it for the owner.',
  },
  // A series names its VAT code, and the scheduler books it at whatever the code says that day. No posted line may name the
  // code yet, so the engine still lets it change; with a standing order in the book that change is a change of the bookings.
  {
    action: 'vat_code_upsert',
    capability: 'post',
    when: () => false,
    whenBook: (ctx, input) => changesHowACodeTaxes(ctx, input) && booksByItself(ctx),
    why: 'This changes the rate, the kind, the form line or the first day of a VAT code while recurring bookings are set up, so they would book at the changed code with nobody asked; an agent drafts it for the owner.',
  },
  // An archived code stops what bills by it (`archived_tax_code`); bringing it back lets it run on. Archiving is the stop button.
  {
    action: 'vat_code_reactivate',
    capability: 'post',
    when: () => false,
    whenBook: (ctx, input) => isArchivedCode(ctx, input.code) && booksByItself(ctx),
    why: 'Bringing back an archived VAT code lets recurring bookings that stopped on it run again with nobody asked; an agent drafts it for the owner.',
  },
  // Critic 0424 (finding 7): a Mandat edit is free, but `applyToPending: true` re-prices a closed period that waits
  // to be billed (US-B04.11's audited override), so it drafts under the dial invoices are issued under (`issue`).
  {
    action: 'retainer_update',
    capability: 'issue',
    when: (input) => input.applyToPending === true,
    why: 'Applying a Mandat change to a closed period that waits to be billed re-prices what that period bills; an agent drafts it for the owner.',
  },
  // Taking something back is governed by the family that made it, on top of the verb's own (`ledger/undoRights.ts` asks the
  // same of a person's rights). Read against the book: only its rows say what the entry, the credit or the receipt was.
  {
    action: 'reverse_entry',
    capability: 'pay',
    when: () => false,
    whenBook: (ctx, input) => typeof input.entryId === 'string' && takesPaymentBack(ctx, input.entryId),
    why: 'The entry paid wages out or set a prepayment off, which an agent does under `pay`; reversing it undoes that payment.',
  },
  {
    action: 'void_vendor_credit',
    capability: 'pay',
    when: () => false,
    whenBook: (ctx, input) =>
      typeof input.vendorCreditId === 'string' &&
      ctx.store.db
        .prepare(
          `SELECT 1 FROM vendor_credit_application a WHERE a.workspace_id = ? AND a.credit_id = ?
              AND NOT EXISTS (SELECT 1 FROM vendor_credit_application_release r WHERE r.workspace_id = a.workspace_id AND r.application_id = a.id) LIMIT 1`,
        )
        .get(ctx.workspaceId, input.vendorCreditId) !== undefined,
    why: 'The credit is set off against a bill, which an agent does under `pay`; voiding it opens that bill again.',
  },
  {
    action: 'goods_receipt_reverse',
    capability: 'post',
    when: () => false,
    whenBook: (ctx, input) =>
      typeof input.grId === 'string' &&
      ctx.store.db
        .prepare(
          `SELECT 1 FROM landed_cost_voucher v
             JOIN landed_cost_target t ON t.voucher_id = v.id AND t.workspace_id = v.workspace_id
             JOIN goods_receipt_doc_line l ON l.id = t.goods_receipt_line_id AND l.workspace_id = t.workspace_id
            WHERE v.workspace_id = ? AND l.gr_id = ? AND v.status = 'allocated' LIMIT 1`,
        )
        .get(ctx.workspaceId, input.grId) !== undefined,
    why: 'The receipt takes its booked landed cost along, and reversing a landed cost is `post`.',
  },
  // D141 follow-up 4 (critic F1): `contacts_merge` re-points the source's recurring schedules onto the
  // target, which is the same retarget `update_recurring_schedule {contactId}` drafts under `issue`. The
  // merge's own tier is `erase`, which the owner may set to `auto` on its own, so a merge that moves an
  // auto-issuing schedule drafts under `issue` too. Read against the book: only the source's schedules
  // can say whether the merge changes who an unattended tick bills. A paused schedule counts (resume is
  // free, D66); an ended one never issues again; a draft-only schedule's tick makes review drafts only.
  {
    action: 'contacts_merge',
    capability: 'issue',
    when: () => false,
    whenBook: (ctx, input) =>
      typeof input.sourceId === 'string' &&
      ctx.store.db
        .prepare("SELECT 1 AS p FROM recurring_schedule WHERE workspace_id = ? AND contact_id = ? AND auto_issue = 1 AND status != 'ended' LIMIT 1")
        .get(ctx.workspaceId, input.sourceId) !== undefined,
    why: 'The merge moves an auto-issuing schedule onto the target contact, so the next tick issues invoices to a different party unattended; an agent drafts it for the owner, as it drafts a schedule contact change.',
  },
  // The same for a recurring supplier bill: after the merge its next bill is booked to, and paid to, the survivor.
  {
    action: 'contacts_merge',
    capability: 'post',
    when: () => false,
    whenBook: (ctx, input) =>
      typeof input.sourceId === 'string' &&
      ctx.store.db.prepare("SELECT 1 AS p FROM bill_series WHERE workspace_id = ? AND contact_id = ? AND status != 'ended' LIMIT 1").get(ctx.workspaceId, input.sourceId) !== undefined,
    why: 'The merge moves a recurring supplier bill onto the target contact, so its next bill is booked to a different party unattended; an agent drafts it for the owner.',
  },
  // US-C00.8 (K1 critic finding 5): a merge MOVES the source's creditor bank profile onto the target when
  // the target has none (`CONTACT_REF_CLASSES`, the bank-profile clash in sales/contactMerge.ts). That
  // decides the IBAN every later payment run pays the target AT, which `set_creditor_bank_profile` drafts
  // under `pay` (D65). The merge's own tier is `erase`, which the owner may set to `auto` on its own, so
  // such a merge drafts under `pay` too. Read against the book: only a source profile with no target
  // profile moves an IBAN; with two, the survivor's stays and the merge decides no payment destination.
  {
    action: 'contacts_merge',
    capability: 'pay',
    when: () => false,
    whenBook: (ctx, input) =>
      typeof input.sourceId === 'string' &&
      typeof input.targetId === 'string' &&
      ctx.store.db
        .prepare('SELECT 1 AS p FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ? LIMIT 1')
        .get(ctx.workspaceId, input.sourceId) !== undefined &&
      ctx.store.db
        .prepare('SELECT 1 AS p FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ? LIMIT 1')
        .get(ctx.workspaceId, input.targetId) === undefined,
    why: 'The merge moves the duplicate\'s IBAN onto the survivor, so every later payment run pays the survivor at it; an agent drafts it for the owner, as it drafts set_creditor_bank_profile.',
  },
  // D01 §13: `allowMoreThanFree` lifts the company's own rule (`stock.oversell` = refuse) for one order. Without it both verbs
  // stay as free for the agent as they were, and with it too while the rule refuses nothing (`off`, `warn`). An ask without a
  // reason is not drafted: the verb answers what is missing, instead of a card nobody could approve.
  {
    action: 'sales_order_confirm',
    capability: 'issue',
    when: () => false,
    whenBookNeeds: asksMoreThanFree,
    whenBook: (ctx, input) => asksMoreThanFree(input) && getSetting<string>(ctx, 'stock.oversell') === 'refuse',
    why: 'Confirming more than is free against the company rule promises a customer goods other orders wait for; an agent drafts the exception for a person who may grant it.',
  },
  {
    action: 'sales_order_update',
    capability: 'issue',
    when: () => false,
    whenBookNeeds: (input) => asksMoreThanFree(input) || asksMoreThanAgreed(input),
    whenBook: (ctx, input) =>
      (asksMoreThanFree(input) && getSetting<string>(ctx, 'stock.oversell') === 'refuse') || (asksMoreThanAgreed(input) && agreedIsBinding(ctx)),
    why: 'Raising an order past what is free, or past what its customer agreed to, lifts a rule of the company; an agent drafts the exception for a person who may grant it.',
  },
  // J01 US-J01.20: naming free goods for a line is as free for the agent as promising them. The list replaces what stands
  // there, so any list can lower what a person named: only the book can say, and a caller without one proposes.
  {
    action: 'sales_order_reserve_lots',
    capability: 'issue',
    when: () => false,
    whenBook: lowersWhatAPersonNamed,
    why: 'Taking away lots a person named for an order line gives their goods to other orders; an agent drafts it for a person.',
  },
  // D03 US-D03.43: a call-off within the agreement is as free for the agent as making the order; past it, it lifts the
  // company's rule and drafts, and only while the rule refuses.
  {
    action: 'sales_agreement_call_off',
    capability: 'issue',
    when: () => false,
    whenBookNeeds: asksMoreThanAgreed,
    whenBook: (ctx, input) => asksMoreThanAgreed(input) && agreedIsBinding(ctx),
    why: 'Calling off more than was agreed, or outside the days of the agreement, lifts a rule of the company; an agent drafts the exception for a person who may grant it.',
  },
  // D03 US-D03.43: a new agreement is as free for the agent as a draft order. Raising one, or changing its price, would let
  // the next call-off pass as agreed, so it drafts; so does opening a closed one again.
  {
    action: 'sales_agreement_save',
    capability: 'issue',
    when: () => false,
    whenBookNeeds: (input) => typeof input.agreementId === 'string',
    whenBook: (ctx, input) => getSetting<string>(ctx, 'sales_orders.call_off') === 'on' && widensAgreement(ctx, input),
    why: 'Agreeing on more, on longer or on another price decides what later call-offs may take without asking; an agent drafts it for a person.',
  },
  {
    action: 'sales_agreement_close',
    capability: 'issue',
    when: () => false,
    whenBookNeeds: (input) => typeof input.agreementId === 'string' && input.reopen === true,
    whenBook: (ctx, input) => input.reopen === true && getSetting<string>(ctx, 'sales_orders.call_off') === 'on',
    why: 'Opening an agreement again lets the customer call off from it; an agent drafts it for a person.',
  },
  // D01 §13 (A07b): writing that blocked goods may be used again frees them for a promise or a delivery, as a booked movement
  // does, so it drafts at the same tier. Blocking them, and every other edit of a lot or a serial, stays free.
  {
    action: 'lot_set_status',
    capability: 'stock',
    when: () => false,
    // Closing or archiving frees nothing: the verb refuses it while goods are in the lot.
    whenBookNeeds: (input) => input.status === 'open',
    // From every other status, an empty lot included: closing a held one first would lift the hold in two steps.
    whenBook: (ctx, input) => input.status === 'open' && (lotRow(ctx, input.lotId)?.status ?? 'open') !== 'open',
    why: 'Releasing a blocked lot makes its goods free to promise and to deliver; an agent drafts it for a person who has looked at them.',
  },
  {
    action: 'lot_update',
    capability: 'stock',
    when: () => false,
    whenBookNeeds: (input) => patchedExpiry(input) !== undefined,
    whenBook: (ctx, input) => {
      const next = patchedExpiry(input);
      const now = lotRow(ctx, input.lotId)?.expiry ?? null;
      // A last day that is none blocks the goods (`lotDay`): any day in its place frees them, so a person looks first.
      return next !== undefined && now !== null && (lotDay(now).unreadable || typeof next !== 'string' || next > now);
    },
    why: 'A later last day, or none, makes expired goods good again; an agent drafts it for a person who has looked at them.',
  },
  {
    action: 'serial_set_status',
    capability: 'stock',
    when: () => false,
    whenBookNeeds: (input) => input.status !== 'scrapped' && input.status !== 'archived',
    whenBook: (ctx, input) =>
      typeof input.serialId === 'string' &&
      input.status !== 'scrapped' &&
      input.status !== 'archived' &&
      ctx.store.db.prepare("SELECT 1 AS p FROM serial WHERE workspace_id = ? AND id = ? AND status IN ('scrapped', 'archived')").get(ctx.workspaceId, input.serialId) !== undefined,
    why: 'Taking a scrapped serial back makes the piece free to promise and to deliver; an agent drafts it for a person who has looked at it.',
  },
  {
    action: 'po_reopen',
    capability: 'send',
    when: () => false,
    whenBook: (ctx, input) =>
      typeof input.poId === 'string' &&
      ctx.store.db.prepare('SELECT 1 AS p FROM purchase_order WHERE workspace_id = ? AND id = ? AND dropship = 1').get(ctx.workspaceId, input.poId) !== undefined,
    why: 'Reopening a direct delivery puts the supplier back in charge of a customer\'s goods, as sending it did; an agent drafts it at the same tier.',
  },
  // D00 S6, integration critic MINOR: a migration step of the `items` data class creates items and, on a
  // take-imported conflict, changes their price through `update_item` (`migration/crudCommit.ts`), the same
  // catalog money the `catalog` dial governs on every other writer. Its own tier is `go-live`, which does not
  // lift `catalog`, so such a step drafts under `catalog` too. Read against the book: only the step row knows
  // its data class.
  {
    action: 'migration_commit_step',
    capability: 'catalog',
    when: () => false,
    whenBook: (ctx, input) =>
      typeof input.stepId === 'string' &&
      ctx.store.db
        .prepare("SELECT 1 AS p FROM migration_step WHERE workspace_id = ? AND id = ? AND data_class = 'items'")
        .get(ctx.workspaceId, input.stepId) !== undefined,
    why: 'A migration step of the items class creates items and changes their prices and VAT codes, the catalog money every other catalog writer drafts under catalog; go-live alone does not lift it.',
  },
];

// --- The creditor IBAN (critic phase0-installable r1, P0.4e-5b), one appended rule -----------------
// `set_creditor_profile` writes the IBAN every future QR-bill of the workspace pays into. An agent seat
// executed it directly, so it could redirect every customer payment with no human, and the human then
// approved an `issue_invoice` draft whose payee they may not re-check. The verb has no required field
// (the IBAN, the name and the address each save alone), so it is keyed on the input: a call that names
// the IBAN or the QR-IBAN, or takes it out (`removeIban`), drafts at the pay tier. The creditor name and address alone decide no
// payment's destination and stay free (the agent may still help complete them).
(INPUT_KEYED_DIAL_RULES as InputKeyedDialRule[]).push({
  action: 'set_creditor_profile',
  capability: 'pay',
  when: (input) => input.iban !== undefined || input.qrIban !== undefined || input.removeIban === true,
  why: 'The creditor IBAN is where every future QR-bill of the workspace is paid; an agent drafts a change to it for the owner, never makes it alone.',
});

// --- The catalog family's two input-keyed verbs (D00 S6 narrowed, round 3) -------------------------------
// price_lists_upsert re-scopes a list (contactId or segment, which price resolution reads); a rename stays free.
(INPUT_KEYED_DIAL_RULES as InputKeyedDialRule[]).push({
  action: 'price_lists_upsert',
  capability: 'catalog',
  when: (input) => input.contactId !== undefined || input.segment !== undefined,
  why: 'A price list\'s contact or segment decides which customers its prices reach; an agent drafts a re-scope for the owner. A rename stays free.',
});
// D00 US-D00.4: a contact's segments decide which segment price lists reach the customer (recorded against C00 in the
// S6 round 3 advisories), so an agent's segment change that gains, loses or re-orders a priced list is the same
// re-scope and drafts under `catalog`. Read against the book: a tag no price list names moves no price and stays free.
(INPUT_KEYED_DIAL_RULES as InputKeyedDialRule[]).push(
  {
    action: 'update_contact',
    capability: 'catalog',
    when: () => false,
    whenBookNeeds: (input) => patchSegments(input) !== undefined,
    whenBook: (ctx, input) => {
      const next = patchSegments(input);
      return next !== undefined && typeof input.contactId === 'string' && segmentChangeMovesPrices(ctx, input.contactId, next) !== undefined;
    },
    why: 'A segment with a price list decides what the customer pays; an agent drafts the change for the owner. Every other contact field, and a segment without a price list, stays free.',
  },
  {
    action: 'contacts_tag',
    capability: 'catalog',
    when: () => false,
    whenBookNeeds: (input) => stringsOf(input.segments) !== undefined,
    whenBook: (ctx, input) => {
      const added = stringsOf(input.segments);
      if (added === undefined || typeof input.contactId !== 'string') return false;
      const contactId = survivorOf(ctx, input.contactId);
      return segmentChangeMovesPrices(ctx, contactId, [...segmentsOfContact(ctx, contactId), ...added]) !== undefined;
    },
    why: 'A segment with a price list decides what the customer pays; an agent drafts the tag for the owner. A role, and a segment without a price list, stay free.',
  },
  // US-C00.40: every new customer takes the template `contacts.default_template` names, its terms and its segments (their
  // prices) with it, so changing THAT template is the setting's own act by another door, and asks what the setting asks.
  {
    action: 'contact_template_save',
    capability: 'issue',
    when: () => false,
    whenBookNeeds: (input) => typeof input.templateId === 'string' && input.templateId !== '',
    whenBook: (ctx, input) => input.templateId === getSetting<string>(ctx, 'contacts.default_template'),
    why: 'Every new customer takes this template by itself, so its terms decide when their invoices fall due; an agent drafts the change for the owner. A template nobody takes by default stays free.',
  },
  // D343 (C00 §2d): what opens a closed customer is a person's word; closing one, or lowering a limit, stays free.
  {
    action: 'contacts_set_standing',
    capability: 'issue',
    when: () => false,
    whenBookNeeds: (input) => typeof input.contactId === 'string',
    whenBook: (ctx, input) => typeof input.contactId === 'string' && standingOpens(ctx, input.contactId, input),
    why: 'Lifting or narrowing a block, a pause or an end day lets a stopped customer order again; an agent drafts it for the owner. Setting one stays free.',
  },
  {
    action: 'contacts_set_credit_limit',
    capability: 'issue',
    when: () => false,
    whenBookNeeds: (input) => typeof input.contactId === 'string',
    whenBook: (ctx, input) => typeof input.contactId === 'string' && limitRises(ctx, input.contactId, input.limitMinor),
    why: 'A higher credit limit lets a customer owe more; an agent drafts it for the owner. A lower one stays free.',
  },
  // Critic 22.12.2026 (F2): a merge puts the duplicate under the survivor's segments and lists, the same change by
  // another door. Its own tier is `erase`, which the owner may set to `auto` on its own.
  {
    action: 'contacts_merge',
    capability: 'catalog',
    when: () => false,
    whenBook: (ctx, input) => typeof input.sourceId === 'string' && typeof input.targetId === 'string' && mergeMovesPrices(ctx, input.sourceId, input.targetId),
    why: 'The two contacts are priced by different price lists, so the merge changes what a customer pays; an agent drafts it for the owner, as it drafts the segment change. A merge of two contacts priced alike asks for nothing more.',
  },
);

/** The strings of an array input, or undefined when it is no array. */
function stringsOf(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}

function patchSegments(input: Readonly<Record<string, unknown>>): string[] | undefined {
  const patch = input.patch;
  return typeof patch === 'object' && patch !== null ? stringsOf((patch as Record<string, unknown>).segments) : undefined;
}

// items_bulk_update: every commit (a set, an archive, a revert) is drafted; a dry run writes nothing and stays free.
// Its `confirmPartial` is never set by an approval: a governed seat passing it is refused human_only by the engine,
// and an approval replays the payload as drafted (a partial revert is a person's yes in the Studio).
(INPUT_KEYED_DIAL_RULES as InputKeyedDialRule[]).push({
  action: 'items_bulk_update',
  capability: 'catalog',
  when: (input) => input.dryRun !== true,
  why: 'A bulk act changes the VAT code, revenue account or category of many items at once; an agent drafts it for the owner. Its dry run writes nothing and stays free.',
});
// item_components_set (D00 S4a): a set's component list decides the VAT code the set carries on every later quote and
// invoice (the Art. 19 70 % test), so a commit is catalog master data like update_item; its dry run writes nothing.
(INPUT_KEYED_DIAL_RULES as InputKeyedDialRule[]).push({
  action: 'item_components_set',
  capability: 'catalog',
  when: (input) => input.dryRun !== true,
  why: 'A set\'s components decide the VAT code it carries on later invoices; an agent drafts the change for the owner. Its dry run writes nothing and stays free.',
});

// --- A Bankkonto's payment details (D156 point 3, the denylist's leg (f)), one appended rule -------
// `update_bank_account` renames a Bankkonto or rewrites its IBAN, currency or linked ledger account. The
// IBAN is the debtor account every later pain.001 run is built from and the currency and ledger account
// decide where its bank lines book, so a governed seat proposes a change to any of the three and the
// human approves it at the pay tier. The predicate is the engine's own `wantsKeyChange` test
// (`bankAccounts.ts`): a field PRESENT in the input, whatever its value, so a call resending the same
// IBAN drafts too (over-governing, the `set_creditor_profile` shape, in exchange for reading no row
// here). A rename alone is cosmetic and stays free.
(INPUT_KEYED_DIAL_RULES as InputKeyedDialRule[]).push({
  action: 'update_bank_account',
  capability: 'pay',
  when: (input) =>
    typeof input.bankAccountId === 'string' &&
    (input.iban !== undefined || input.currency !== undefined || input.ledgerAccountId !== undefined || input.lowestBalanceMinor !== undefined),
  why: "A Bankkonto's IBAN, currency or ledger account decides where payment runs debit and where its bank lines book, and its lowest balance is the owner's own warning; an agent drafts a change for the owner. A rename stays free.",
});

// --- D161 (owner, 11.10.2026), the input-keyed half of the approval map, one appended block --------
// Four verbs whose schema requires no field beyond the tenant, so the name map cannot hold them (the
// "no bare-tenant draftable" rule in test/agent/trust.test.mjs), or whose consequence depends on the
// input. Each predicate is the input that carries the governed act.
(INPUT_KEYED_DIAL_RULES as InputKeyedDialRule[]).push(
  {
    // D161.3: the VAT number is printed into the Swico billing information of every QR-bill rendered
    // from now on, the QR-bills of invoices already issued and still open included (`invoice.ts` reads
    // `workspace.mwst_no` live). Name, legal form and UID alone stay free.
    action: 'update_company_profile',
    capability: 'vat-file',
    when: (input) => input.mwstNo !== undefined || input.vatNumber !== undefined,
    why: 'The MWST number reaches the QR-bills of open invoices when they are rendered again; an agent drafts a change to it for the owner.',
  },
  {
    // D330 (A22 §4a.2): whether an account is revalued decides what an open proposal to book the revaluation books.
    action: 'update_account',
    capability: 'post',
    when: (input) => input.fxRevaluation !== undefined,
    why: 'Whether the foreign money of an account is revalued moves the figures of the year; an agent drafts a change to it for the owner. A rename stays free.',
  },
  {
    // US-A11.36: which own account the customers' money comes into, at the tier of the setting it writes. Keyed on the
    // account, named or null (the choice taken away); a call without it is refused by the verb and writes nothing.
    action: 'set_invoice_account',
    capability: 'issue',
    when: (input) => input.bankAccountId !== undefined,
    why: 'New invoices ask for payment into the account chosen here; an agent drafts the choice for the owner.',
  },
  {
    // Either door of C02's accept (by id, or by the single-use token) makes the quote binding; a call
    // naming neither is refused by the verb itself (`invalid_input`) and writes nothing.
    action: 'quotes_accept',
    capability: 'issue',
    when: (input) =>
      (typeof input.quoteId === 'string' && input.quoteId.length > 0) || (typeof input.token === 'string' && input.token.length > 0),
    why: 'Accepting makes the quote binding and spends its accept link; an agent drafts it for the owner.',
  },
  {
    // The two scheduler ticks take only the tenant (and an optional asOf), so every call is the governed
    // one. Governed for the AGENT SEAT's own call only: the `till up` scheduler runs the automation tick
    // as `system` through `action.run`, and a rule or the approval replay dispatches through
    // `invokerFor`, none of which meets the transport seam (asserted in dial-covers-d161.test.mjs).
    action: 'run_due_recurring',
    capability: 'issue',
    when: () => true,
    why: 'The recurring tick makes every due invoice and issues the auto-issuing ones; an agent drafts the tick for the owner.',
  },
  {
    // The sign-off on working time (ArG). Keyed on a NON-EMPTY selection: `entryIds: []` approves nothing
    // and the verb refuses it itself (`invalid_input`) without writing, so the call answers the same
    // refusal on every face (conformance rule 7) instead of drafting a Vorschlag that can only fail.
    action: 'time_approve',
    capability: 'close-period',
    when: (input) => Array.isArray(input.entryIds) && input.entryIds.length > 0,
    why: 'Approving working time signs it off in the approver\'s name and makes it billable; an agent drafts it for the owner.',
  },
  {
    action: 'run_due_automations',
    capability: 'customize',
    when: () => true,
    why: "The automation tick fires every due rule in its author's name, unattended; an agent drafts the tick for the owner.",
  },
);

// --- D172, the workspace settings registry, generated: one rule per dial family in use per verb ------
// A setting's change drafts under the dial family its registry row declares (`dialCapability`): a display
// preference under `customize`, a setting that changes what money does under its money family, exactly as
// the per-capability config verbs do (`set_qr_auto_apply` is `pay`, `set_fx_method` is `vat-file`). Keyed
// on `key`; an unknown key resolves to `customize` and the verb then refuses it `unknown_setting`. Only the
// families the registry actually uses (plus `customize`, the floor) get a rule, so no rule exists that can
// never match.
for (const action of ['settings_set', 'settings_reset']) {
  const families = [...new Set<string>(['customize', ...SETTINGS.map((s) => s.dialCapability)])];
  for (const capability of families) {
    (INPUT_KEYED_DIAL_RULES as InputKeyedDialRule[]).push({
      action,
      capability,
      // D202 point 6: the reason is optional, so the rule keys on the key alone. A reasonless call is governed
      // like any other (it used to match nothing here and, once the verb stopped refusing reason_required,
      // would have run undrafted: the fail-open the D202 security review caught).
      when: (input) => typeof input.key === 'string' && input.key.length > 0 && dialCapabilityForSetting(input.key) === capability,
      why: 'A workspace setting decides how TILL behaves for everyone from the next action on; an agent drafts a change for the owner at the tier of what the setting governs.',
    });
  }
}

/**
 * The INPUT-ONLY tier of an automation-rule write (non-author critic R3-2, owner decision 28.09.2026),
 * or undefined when the write lets nothing new fire. The transport seam does not stop here: it reads
 * the stored rule through `governedDialCapability` (`ruleTier.ts`, D141.5 R4-1), where this answer stays
 * one candidate and `customize` is a floor, so a template-only patch or an enable cannot fall back to
 * `customize` alone. A rule fires its verb as its author,
 * internally, outside the seam, so the write that makes a rule fire, or changes what a firing rule does,
 * is governed at the tier of the verb it fires (`post` for a `post_entry` rule, `issue` for an
 * `issue_invoice` rule), and at `customize` when that verb is not dial-governed or cannot be read from
 * the input. `update_automation_rule` is governed on any trigger, condition or action change: the rule
 * may be a human's ENABLED rule, which then fires the new action as that human.
 */
function automationRuleTier(action: string, input: Readonly<Record<string, unknown>>): string | undefined {
  const tierOf = (ruleAction: unknown): string => {
    if (typeof ruleAction !== 'object' || ruleAction === null) return 'customize';
    const a = ruleAction as { tool?: unknown; inputTemplate?: unknown };
    if (typeof a.tool !== 'string' || a.tool === 'create_automation_rule' || a.tool === 'update_automation_rule') return 'customize';
    const template = typeof a.inputTemplate === 'object' && a.inputTemplate !== null ? (a.inputTemplate as Record<string, unknown>) : {};
    return dialCapabilityForCall(a.tool, template) ?? 'customize';
  };
  if (action === 'create_automation_rule') {
    if (typeof input.name !== 'string' || input.enabled === false) return undefined;
    return tierOf(input.action);
  }
  if (action === 'update_automation_rule') {
    const patch = input.patch;
    if (typeof input.ruleId !== 'string' || typeof patch !== 'object' || patch === null) return undefined;
    const p = patch as Record<string, unknown>;
    if (!('trigger' in p) && !('condition' in p) && !('action' in p)) return undefined;
    return 'action' in p ? tierOf(p.action) : 'customize';
  }
  return undefined;
}

/** Every tier an automation-rule write can resolve to, in resolution order (`customize` last). */
const AUTOMATION_RULE_TIERS: readonly string[] = [
  ...new Set([...Object.values(DIAL_CAPABILITY_FOR_ACTION).filter((c) => c !== 'customize'), 'customize']),
];

// --- The governance check of 28.09.2026 (critic R3-2), generated: one rule per tier per verb --------
for (const action of ['create_automation_rule', 'update_automation_rule']) {
  for (const capability of AUTOMATION_RULE_TIERS) {
    (INPUT_KEYED_DIAL_RULES as InputKeyedDialRule[]).push({
      action,
      capability,
      when: (input) => automationRuleTier(action, input) === capability,
      why: 'A rule fires its verb as its author, outside the seam; a write that makes a rule fire, or changes what a firing rule does, drafts at the tier of the verb it fires.',
    });
  }
}

/**
 * Whether ANY rule for this verb is book-keyed (`whenBook`). A caller that holds no book (the plugin
 * bridge) cannot evaluate such a rule, so it must fail CLOSED on the verb (round-4 critic N1), or, given the input, on
 * the inputs the rule says it can govern (`whenBookNeeds`).
 */
export function hasBookKeyedDialRule(name: string, input?: Readonly<Record<string, unknown>>): boolean {
  return INPUT_KEYED_DIAL_RULES.some(
    (r) => r.action === name && r.whenBook !== undefined && (input === undefined || r.whenBookNeeds === undefined || r.whenBookNeeds(input)),
  );
}

/**
 * The capabilities the BOOK-keyed rules (`whenBook`, critic round 3 N2) give ONE call, read against the
 * book. The transport seam adds them through `governedDialCapability` (ruleTier.ts); a reader without a
 * book (`dialCapabilityForCall`) sees such a rule as not matching, which is the free answer a no-op
 * deserves, while `dialCapabilitiesForVerb` still names the capability, so the verb counts as governable.
 */
export function stateKeyedDialCapabilities(ctx: WorkspaceContext, name: string, input: Readonly<Record<string, unknown>>): string[] {
  return INPUT_KEYED_DIAL_RULES.filter((r) => r.action === name && r.whenBook !== undefined && r.whenBook(ctx, input)).map((r) => r.capability);
}

/**
 * The dial capability governing ONE CALL: the name-keyed map first, then the input-keyed rules.
 * `undefined` means the call is not dial-governed and the transport runs it exactly as before.
 */
export function dialCapabilityForCall(
  name: string,
  input: Readonly<Record<string, unknown>>,
  rules: ReadonlyArray<InputKeyedDialRule> = INPUT_KEYED_DIAL_RULES,
): string | undefined {
  return dialCapabilitiesForCall(name, input, rules)[0];
}

/**
 * How severe a dial capability's act is, most severe first: the irreversible seal of a period, the
 * cutover into the real books, an erasure, the statutory filing claim, money leaving, a frozen numbered
 * document, an outbound send, data shared outside, a reminder, a posting, then the two configuration
 * families. It orders the
 * candidates of a call that matches SEVERAL input-keyed rules (critic R3 on cl-periods: the FIRST
 * match used to win, so an extra input field matching an earlier, looser rule could move a call to
 * a weaker dial). A capability missing here sorts last; a guard test holds it equal to the dial set.
 */
export const DIAL_SEVERITY: readonly string[] = [
  'close-period',
  'go-live',
  // D156: an erasure has no way back at all, so it outranks every family with a correction.
  'erase',
  'vat-file',
  'pay',
  'issue',
  'send',
  // D156: data leaving the machine is an outbound act, beside `send`.
  'share',
  'dun',
  'post',
  // J06 §11.12: one answer decides what a whole old book is worth, above the ordinary stock act.
  'stock-takeover',
  // D161: stock moves value without an entry, below the posting it never makes.
  'stock',
  // Below every family that books or moves something: a cancelling act is named after what it takes back, while that asks.
  'cancel',
  'plugin-install',
  // D00 S6: the item master, below erase and post, next to customize (its writes are reversible configuration of
  // what a line is filled with, never a booking).
  'catalog',
  'customize',
];

function severityOf(capability: string): number {
  const i = DIAL_SEVERITY.indexOf(capability);
  return i === -1 ? DIAL_SEVERITY.length : i;
}

/**
 * EVERY dial capability that governs one call, most severe first: the name-keyed one when the verb has
 * it (a by-name verb is governed by its name alone, whatever its input), else every input-keyed rule
 * that matches, never only the first. `dialCapabilityForCall` answers the most severe of them for a
 * reader without a book (the hub's label); the transport seam (`governedDialCapability`) reads the
 * book and drafts when ANY of them would (`strictestDialCapability`), so no rule order and no extra
 * input field can ever make a call looser than its strictest match.
 */
export function dialCapabilitiesForCall(
  name: string,
  input: Readonly<Record<string, unknown>>,
  rules: ReadonlyArray<InputKeyedDialRule> = INPUT_KEYED_DIAL_RULES,
): string[] {
  const byName = DIAL_CAPABILITY_FOR_ACTION[name];
  if (byName !== undefined) return withCancelTier(name, withAttachTier(name, input, [byName]));
  const matched = new Set<string>();
  for (const rule of rules) {
    if (rule.action === name && rule.when(input)) matched.add(rule.capability);
  }
  return withAttachTier(name, input, [...matched].sort((a, b) => severityOf(a) - severityOf(b)));
}

/**
 * N02 (D183): the four acts that take `attach`, mirrored from `ATTACH_TARGET_KIND` in
 * `src/core/files/attach.ts` (`test/files/chat-belege.test.mjs` holds the two lists equal). Kept here as a
 * plain list so the agent module never imports the files module.
 */
export const ATTACH_DIAL_ACTS: readonly string[] = ['post_entry', 'book_bank_line', 'create_vendor_bill', 'record_expense'];

/**
 * N02 (D183), THE ONE INPUT THAT WIDENS A BY-NAME VERB: a call that links a Beleg through `attach` is
 * governed by the STRICTER of its own dial and the dial that governs `files_link` (linking posted
 * evidence locks it for ten years), so `attach` never carries a link past the dial `files_link` would
 * meet. The candidates stay most severe first; the transport seam drafts when ANY of them would.
 * `create_vendor_bill`, ungoverned by itself, is governed by the `files_link` family alone when it attaches.
 */
function withAttachTier(name: string, input: Readonly<Record<string, unknown>>, caps: string[]): string[] {
  if (!ATTACH_DIAL_ACTS.includes(name)) return caps;
  const attach = input.attach;
  if (!Array.isArray(attach) || attach.length === 0) return caps;
  const linkTier = DIAL_CAPABILITY_FOR_ACTION.files_link;
  if (linkTier === undefined || caps.includes(linkTier)) return caps;
  return [...caps, linkTier].sort((a, b) => severityOf(a) - severityOf(b));
}

/** The acts the level «cancel» governs whatever their input: a name-keyed verb is governed by its name alone. */
const CANCELS_BY_NAME: ReadonlySet<string> = new Set([...CANCELS_ALWAYS, 'void_vendor_bill', 'void_vendor_credit', 'reopen_bank_line', 'override_qr_match', 'import_pain002']);

/** A cancelling act asks for the level «cancel» on top of its own family, so opening that family alone never opens it. */
function withCancelTier(name: string, caps: string[]): string[] {
  return CANCELS_BY_NAME.has(name) ? [...caps, 'cancel'].sort((a, b) => severityOf(a) - severityOf(b)) : caps;
}

/**
 * Every dial capability a verb CAN be governed under, most severe first: its name-keyed family, else
 * every capability one of its input-keyed rules names. Empty for a verb the dial never governs. The
 * transport seam reads it for a call whose input is too incomplete to say which rule applies (D156
 * critic F1): such a call to a verb that can be governed is refused, never run past the dial.
 */
export function dialCapabilitiesForVerb(name: string, rules: ReadonlyArray<InputKeyedDialRule> = INPUT_KEYED_DIAL_RULES): string[] {
  const byName = DIAL_CAPABILITY_FOR_ACTION[name];
  if (byName !== undefined) return withCancelTier(name, [byName]);
  const caps = new Set(rules.filter((r) => r.action === name).map((r) => r.capability));
  return [...caps].sort((a, b) => severityOf(a) - severityOf(b));
}

/**
 * D156: the consequence of every verb that carries one, RESOLVED from the one catalogue in
 * `consequences.ts` (the verb's own entry, else its name-keyed dial family's). This is the set of verbs
 * the MCP descriptions, `_meta`, the API catalog and the Studio projection carry: every name-keyed
 * governed verb plus every verb with an entry of its own (the input-keyed ones and the G22 checklist
 * verbs). An input-keyed verb with no entry of its own resolves per CALL through `consequenceFor`.
 */
export const CONSEQUENCE_ENTRY_FOR_ACTION: Readonly<Record<string, Consequence>> = Object.fromEntries(
  [...new Set([...Object.keys(DIAL_CAPABILITY_FOR_ACTION), ...Object.keys(CONSEQUENCE_FOR_VERB)])]
    .map((verb) => [verb, consequenceFor(verb, DIAL_CAPABILITY_FOR_ACTION[verb])] as const)
    .filter((pair): pair is readonly [string, Consequence] => pair[1] !== undefined),
);

/**
 * The English consequence sentence per verb, a PROJECTION of `CONSEQUENCE_ENTRY_FOR_ACTION` (D156).
 * Applied onto the built `ACTIONS` by `registry.ts` (`ActionDef.consequence`), which the MCP tool
 * description ends with; a name here that resolves to no action THROWS at load, so the map cannot rot.
 */
export const CONSEQUENCE_FOR_ACTION: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(CONSEQUENCE_ENTRY_FOR_ACTION).map(([verb, c]) => [verb, c.en]),
);
