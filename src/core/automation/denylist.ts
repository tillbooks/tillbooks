import { ACTS_BEYOND_COMPANY } from './beyondCompany.js';

/**
 * THE VERBS NO RULE MAY EVER FIRE, in a module of their own so every enforcement point can import
 * them without a cycle.
 *
 * This lived in `rules.ts` until the F5 critic measured what that cost (F5-C1, 30.07.2026,
 * `docs/critique/f5-critic.md`): `rules.ts` imports `fire.ts` (for `isSelfTriggering`), so the fire
 * path could not import the denylist back without a circular import, and it simply did not. The
 * denylist was enforced at SAVE time only, while `evaluateAndFire` and `retryAutomationRun` invoked
 * whatever `action_tool` the stored row carried. Every verb the F5 pass added was a legal, saveable
 * action one commit earlier, so the branch created the exact population it failed to protect: the
 * critic fired `close_year` (a fiscal year sealed, nothing walks it back), `unlock_period`,
 * `set_role` and `create_workspace` from stored rows, all `status ok`. Three layers now consult this
 * set: the save path (`rules.ts`), the fire path and its retry (`fire.ts`), and the one-time data
 * migration that disables stored rules naming a denied verb (`store/migrations.ts`).
 *
 * `isRegisteredWriteAction` is a permissive test by design: the legal set of actions IS the write half
 * of `ACTIONS`, so a capability makes its verbs automatable by doing nothing at all. That is the right
 * default and it is documented as such in `events.ts`. It is not a complete answer, because it says
 * only "is this a write", and some writes must never be reached by a stored template firing at 03:00.
 *
 * THE CRITERION, stated so the list can be argued with. C00's remediation authored it with two legs
 * and named `close_year` and `unlock_period` as "the next real candidates... not C00's remediation to
 * make"; the F5 retrofit pass (30.07.2026, `docs/planning/f5-retrofit-survey.md`) made that call
 * across all write verbs. A verb belongs here when:
 *
 *  (a) its effect cannot be undone by another verb;
 *  (b) it discharges a legal duty a human has to own;
 *  (c) it decides WHO may act in the workspace, in either direction;
 *  (d) it acts outside the tenant the rule lives in, so the fire path's §H-TENANT overwrite cannot
 *      bind it;
 *  (e) it administers the unattended subsystem itself;
 *  (f) it alters a payment destination (D65, owner-decided 30.07.2026): who receives money, or what
 *      a counterparty is told to pay.
 *
 * The entries, by leg:
 *
 *  - (a) `contacts_merge` mints a one-way tombstone; `contacts_anonymise` erases personal data. Both
 *    are C00's, both are spec-forbidden, and a revDSG erasure path must stay outside the
 *    customization system entirely (§6b Fixed).
 *  - (a) the hard deletes (`delete_account`, `delete_cost_center`, `delete_draft`, `delete_item`,
 *    `item_categories_delete`) destroy a row with no reversing verb, and D00's later pair
 *    (`price_lists_delete`, `price_lists_unset_price`) destroys dated pricing history the same way.
 *    `files_delete` erases a business record and its bytes for good. `archive_*` is the automatable
 *    counterpart of every one of these and stays automatable.
 *  - (a) `close_year` hard-seals a fiscal year and sweeps the P&L into equity; no verb reopens it.
 *  - (b) `vat_mark_filed` records a filing with the ESTV and hard-locks the months, and
 *    `vat_saldo_declaration_basis` moves the figure of a Steuerperiode that is or will be declared
 *    (the F11 finding: under Saldo a return is recomputed from the rule that governed the period). A
 *    statutory statement is not something a rule gets to make. `unlock_period` is the same leg from
 *    the other side: prising open a hard lock protecting filed figures at 03:00, with nobody
 *    watching, removes a statutory protection a human has to own.
 *  - (c) `revoke_member` removes a person's access, and the same lockout is reachable by two other
 *    names: `set_role` (demote to `viewer`) and `define_role` (strip the bundle every holder
 *    resolves). Listing one of the three and not the others would make the entry decorative.
 *    `invite_member` is the other direction of the same decision: who may see the books is a
 *    decision a person makes, and A24's own asymmetry says granting is the guarded direction.
 *  - (d) `create_workspace`, `bootstrap_workspace` and `accept_invite` take no `workspaceId`, so
 *    `evaluateAndFire`'s tenant overwrite binds NOTHING: a rule naming one would mint tenants or
 *    redeem invite tokens outside the workspace it lives in, ungated, because pre-workspace verbs
 *    resolve no capability at all.
 *  - (e) `create_automation_rule`, `update_automation_rule` and `enable_automation_rule` let a rule
 *    mint, retarget or switch on rules: `enable` is the direct bypass of the P8 gate (an
 *    agent-authored rule lands disabled so a HUMAN enables it), and `update` can retarget an
 *    enabled, human-approved rule's action so the approval goes stale without a human.
 *    `run_due_automations` and `retry_automation_run` re-drive the fire path from inside a firing;
 *    both hold an `ActionInvoker`, and D50's remediation gated the tick precisely so it is never
 *    driven by an unattended caller.
 *  - (e) A12's recurring schedules are a SECOND standing unattended writer, and the same leg binds
 *    them for the same reasons. `create_recurring_schedule` lets a rule mint an invoice generator
 *    no human approved; `update_recurring_schedule` can retarget an approved schedule's contact,
 *    amount or `autoIssue` so the approval goes stale (the `update_automation_rule` argument
 *    verbatim); and `run_due_recurring` re-drives a generation loop from inside a firing, the
 *    shape D50 gated `run_due_automations` for. The three lifecycle directions stay automatable
 *    per D66 (owner-decided 30.07.2026): `pause_recurring_schedule` and `end_recurring_schedule`
 *    are STOP buttons, and `resume_recurring_schedule` can neither retarget the template nor flip
 *    `autoIssue`, so it restores only what a person already configured; the run log records every
 *    generated occurrence and the 24-period cap bounds any catch-up burst. No data migration
 *    accompanies these three entries: the verbs land in the same commit, so no stored rule can
 *    predate their denial.
 *  - (f) `set_creditor_profile` rewrites `workspace.creditor_iban`, the field every QR bill is built
 *    from, and `send_invoice` stays deliberately automatable as the showcase: the critic's C8 probe
 *    composed the two into "one rule repoints the payee, the showcase mails QR bills payable to it",
 *    with not one denied verb involved. `update_bank_account` can rewrite a Bankkonto's IBAN and
 *    details, which D65 names explicitly ("bank-account details used in payment instructions"): A18
 *    creditor payments builds payment instructions from exactly those rows.
 *  - (f) `set_creditor_bank_profile` (A18) is the vendor payment-target verb this note used to say
 *    did not exist yet. It writes the ONE fact `create_payment_batch`'s pain.001 instruction reaches
 *    a vendor at (A17's `vendor_bill` carries no IBAN, so A18 added this table). A rule that could
 *    fire it would let a stored template repoint where a future payment run's money goes, with
 *    nobody watching, which is leg (f) verbatim. `create_payment_batch` and `generate_pain001`
 *    themselves stay OFF this list and are §6b's accepted automation actions: neither can choose or
 *    change a creditor's IBAN, they only ever consume whatever `set_creditor_bank_profile` already
 *    set, through a verb that IS gated here. The A18 critic's DQ1 held this stance defensible only
 *    ONCE a discard path existed (an unattended `create_payment_batch` would otherwise lock every
 *    payable into an undiscardable batch whose only exit was to pay it). `discard_payment_batch`
 *    (F4) is that path, so the stance now holds: an automated draft is fully recoverable, and the
 *    money still moves only at `mark_batch_paid`, which is denied below. Recorded as D82.
 *
 * G10 migration maps: `migration_set_map` and `migration_apply_map_template` are DELIBERATELY automatable, and the spec
 * says so rather than leaving it to the permissive default (§6b: G10 "accepts automation actions naming its own write
 * verbs ... a rule that applies a house template when a plan is created is the plausible one").
 * `migration_save_map_template` is not (leg (d), below): what it writes is offered in every company. For the two, no
 * leg holds: a map is configuration corrected by writing it again (not (a)); it discharges no
 * statute (the COMMIT that consumes a map is G09's, behind its own gates, not (b)); it decides no
 * membership (not (c)); every verb takes `workspaceId`, so the fire path's tenant overwrite binds
 * them (not (d), and the operator-scoped template a firing can reach is only ever the RULE
 * AUTHOR's own, because the firing runs as the author); they administer nothing unattended (not
 * (e)); and a map names ledger accounts and tax codes, never an IBAN or payment destination (not
 * (f)). A wrong map still cannot become a wrong posting unattended: setMap validates every target
 * at write, and the unmapped-balance gate blocks G09's preview regardless of who wrote the map.
 *
 * C01 leads & deals: all eight writes (`deals_create`, `deals_update`, `deals_move`, `deals_mark`,
 * `deals_log_activity`, `deals_to_quote`, `pipelines_upsert`, `pipeline_stages_upsert`) are
 * DELIBERATELY automatable, and the spec says so rather than leaving it to the permissive default
 * (§6b: every deals verb is nameable as an automation action). No leg holds: a deal is
 * pre-financial state corrected by writing it again, `deals_mark` included, because `open` is a
 * legal target that reopens a closed deal (not (a)); it discharges no statute (not (b)); decides
 * no membership (not (c)); every verb takes `workspaceId`, so the tenant overwrite binds (not
 * (d)); administers nothing unattended (not (e)); and names no payment destination (not (f)).
 * `deals_to_quote` deserves its own sentence: it delegates through the dispatch AS THE RULE
 * AUTHOR, so the quote verb's own `issue` gate is re-checked live against them, and what it mints
 * is a DRAFT document that A10's lifecycle gates before any money exists.
 *
 * D03 sales orders & delivery notes: all nine writes (`sales_order_create`, `sales_order_from_quote`,
 * `sales_order_confirm`, `sales_order_unconfirm`, `sales_order_cancel`, `sales_order_invoice`, `delivery_note_create`,
 * `delivery_note_issue`, `delivery_note_render`) are DELIBERATELY automatable, and spec §5/§6b names
 * the five consequence-bearing ones as accepted rule actions ("when a confirmed order`s Priorität is
 * hoch, auto-create the delivery note"). No leg holds: an order is operational state a cancel walks
 * back (not (a)); it discharges no statute, D03 POSTS NOTHING (not (b)); decides no membership (not
 * (c)); every verb takes `workspaceId`, so the tenant overwrite binds (not (d)); administers nothing
 * unattended (not (e)); and names no payment destination (not (f)). Two ride behind a second fence
 * already: `delivery_note_issue` is P8-gated (stock leaves the shelf) AND trips D01`s
 * `manage_master_data` inside stock.move, and `sales_order_invoice` only ever mints an A11 DRAFT that
 * A10`s lifecycle gates before any money exists, the `deals_to_quote` shape one family over.
 * `delivery_note_render` files a local Beleg and transmits nothing (OP4).
 *
 * E02 HR-lite: fourteen of its fifteen verbs are DELIBERATELY automatable (the fifteenth,
 * `expense_claim_reverse`, D168, is denylisted under (b) below), and spec §5/§6b names the four
 * consequence-bearing ones (`expense_claim_approve`, `expense_claim_reject`, `expense_claim_reimburse`,
 * `hr_absence_record`) as accepted rule actions, the auto-approve-under-threshold automation being the
 * worked example. No leg holds, and the reasoning is worth stating because approve and reimburse look
 * like leg (b)/(f) candidates. `expense_claim_approve` posts a REVERSIBLE liability (a wrong approval
 * is walked back by an A02 reversing entry plus a fresh claim), it is NOT a statutory statement to any
 * authority (not (b)), and the two controls a stored-input `confirm:true` might seem to bypass both
 * still bind on every firing: the `self_approval` refusal (a firing runs as its rule author, so a
 * rule cannot approve its author`s own claim; D240: a governed seat never approves, and an unlinked claimant
 * needs a person`s confirmation) and the `spesen.approve` capability re-checked live
 * against that author. `expense_claim_reimburse` is NOT leg (f): it changes NO payment destination
 * (the payee is the claim`s own employee contact, FIXED AT APPROVAL in `payee_contact_id` (D240, sp-use-snap-payee):
 * a contact changed since is refused `payee_changed` unless a person confirms, never a rule), and the verb names no IBAN), and
 * in the OSS core it TRANSMITS NOTHING (`transmitted:false, reason:'cloud_tier'`), so an automated
 * reimburse books a reversible 2260 (employee payable) settlement and prepares a LOCAL file a human must
 * still transmit: no money leaves the business unattended. It is also idempotent (paid at most once).
 * The other ten writes are reversible drafts/records over personnel data, gated by `hr.manage`/
 * `spesen.submit` re-checked against the firing`s author. `mark_batch_paid`-style money movement, the
 * D77 shape, simply does not exist in E02: transmission is the cloud tier`s, not a verb here.
 *
 * DELIBERATELY NOT HERE, so the omissions are on the record rather than forgotten:
 * `delete_saved_view` destroys a display preference and no record; `folders_delete` only ever
 * deletes an EMPTY folder that `folders_upsert` recreates exactly; `files_set_retention` refuses to
 * shorten below the statutory floor and a manual extension can be lowered again, so leg (a) does not
 * hold; `disable_automation_rule` and `archive_automation_rule` are the STOP directions and
 * must stay automatable or the denylist becomes a blanket; `send_invoice` is the automation
 * showcase itself (issue, then send); `create_bank_account` mints a NEW register row and repoints
 * nothing that exists, so leg (f) does not hold (and the row it mints has never been told to a
 * counterparty); `update_company_profile` alters what an invoice SAYS (name, UID, MWST number),
 * never where money goes; and `account_set_tax_default` defaults a tax code onto future postings,
 * which alters figures a reversible posting carries, not a destination.
 */
export const NOT_AUTOMATABLE: ReadonlySet<string> = new Set([
  // (a) irreversible
  'contacts_merge',
  'contacts_anonymise',
  'delete_account',
  'delete_cost_center',
  'delete_draft',
  'delete_opening_draft',
  'delete_item',
  'item_categories_delete',
  'line_set_delete',
  'contact_template_delete',
  'price_lists_delete',
  'price_lists_unset_price',
  'files_delete',
  // (a) E01: a hard delete of a sign-request draft with no reversing verb. Everything else E01
  // ships stays automatable per its §6b (`sign_requests_create` through `sign_requests_withdraw`
  // are its ACCEPTED actions: an accepted quote can drop a signature request unattended), and the
  // one outbound verb, `sign_requests_send`, carries its own P8 confirm gate INSIDE the verb, so a
  // rule that fires it still stops at the draft; no automation bypasses the approval dial.
  'sign_requests_delete_draft',
  // (a) B01: a hard delete of a working-time row with no reversing verb, and the row is an ArG
  // Art. 46 record while it lives. The engine already refuses past `submitted`, so what this entry
  // denies is a stored template erasing not-yet-frozen hours at 03:00. Everything else B01 ships
  // stays automatable per its §6b (`time_approve`, `time_lock`, `rate_card_upsert`,
  // `rate_card_end` are its ACCEPTED actions; a firing still runs against the rule author's A24,
  // so a rule cannot approve what its author could not).
  'time_delete',
  'close_year',
  // (b) statutory acts a human owns
  'vat_mark_filed',
  'vat_saldo_declaration_basis',
  // r-due-extend (12.12.2026): recording an ESTV extension decides whether a period reads overdue; a person records it.
  'vat_due_extend',
  'vat_box_add',
  'vat_box_remove',
  'vat_filing_rhythm_set',
  // (b) A07 §3.1b: on which day a reversal between two methods reports is a judgment nobody published a rule for.
  'state_reversal_method',
  // Whether the MWST is paid: a person or an agent that looked says it, no stored rule.
  'vat_mark_paid',
  // That a cost has no MWST: a person or an agent that looked says it, no stored rule.
  'vat_no_code_state',
  'unlock_period',
  // (b) D239 B01: lifting an approval or the lock of the ArG working-time record is the time twin of
  // `unlock_period`, a human judgment with a required reason; a stored rule never reopens hours.
  'time_reopen',
  // (b) A25: the Treuhänder's sign-off on a checked entry. It discharges no statute by itself, but
  // it is the judgment the A03 lock and the filing exports then stand on, and a stored template
  // approving entries at 03:00 is exactly the "self-review fails toward whatever fired last"
  // failure the review layer exists to prevent. `comment_entry`, `flag_entry` and `prepare_period`
  // stay automatable (metadata that can only ever ADD a question, never settle one); the three
  // `export_*` tools are READS, which the fire path refuses structurally.
  'approve_entry',
  // (b) A25 §11: the same sign-off for several entries, and settling a question a person asked.
  'approve_entries',
  'unflag_entry',
  // (c) who may act
  'revoke_member',
  'set_role',
  'define_role',
  'invite_member',
  // The one Selbstbindungs-Riegel (M4): pausing, dating, blocking and archiving are who may act too.
  'set_member_suspended',
  'set_member_expiry',
  'set_role_action_rights',
  'set_role_area',
  'copy_role',
  'set_members',
  'archive_role',
  // D264: minting or revoking a credential is who may act, and minting is a person's act only.
  'mint_api_token',
  'revoke_api_token',
  // (c) applied to a money JUDGMENT (D77, 31.07.2026, answering the A21 critic's F1/F2). Both
  // verbs carry a `confirmed` field, and a stored rule's `action_input` is caller input: a rule
  // author could write `confirmed: true` once and the gate would never bind again, settling a
  // medium-confidence match, or reversing a human's settlement and repointing the money onto
  // another debtor, unattended, triggered by the very event that says a human must look. D77's
  // line: a SEND confirmation dispatches an artefact whose content the invariants bound (D70:
  // `send_invoice` and `send_dunning_run` stay automatable, the rule author owns the outcome),
  // while a JUDGMENT confirmation decides a question the engine itself scored as undecided, about
  // whose money arrived. Only the second is denied. Unattended matching rides exclusively the
  // capability's own designed path: the auto-apply dial, which takes live `high` scores only and
  // is itself denied below.
  'apply_qr_match',
  'override_qr_match',
  // (c) A18's own judgment confirmation, the same D77 shape one capability over. `mark_batch_paid`
  // carries `confirmation:true`, and what it asserts is not a stored predicate but "the bank actually
  // executed this transfer", a fact no rule's condition over stored fields can know. A stored
  // `action_input` could set `confirmation:true` once and settle every future batch unattended,
  // posting outgoing payments with nobody having looked at a bank statement. `create_payment_batch`
  // and `generate_pain001` stay automatable (§6b): neither posts, and generating is the dispatch a
  // human then reviews before the confirm, exactly D77's "dispatch confirmation" half.
  'mark_batch_paid',
  // (c) D237 (kr-appr-release): the release is the second pair of eyes on a large run; a rule that released it
  // would be the first pair releasing itself, unattended.
  'release_payment_batch',
  // (c) A18 US-A18.24: that a supplier has the advice is a fact outside the book; no condition over stored fields knows it.
  'mark_payment_advice_sent',
  // (c) D237 (kr-appr-threshold): the approval is the second person on a large bill; a rule approving it would be
  // the drafter approving their own bill, unattended.
  'approve_vendor_bill',
  // (c) D237 (kr-pay-status-report): the report is a fact the bank states about money it did not move; a stored
  // rule replaying a report would reverse payments with nobody having seen the bank's file.
  'import_pain002',
  // (e) D237 (kr-rec-series): a recurring supplier bill is a standing unattended writer, the A12 argument verbatim:
  // a rule must not mint a series no person approved, nor re-drive the generator from inside a firing.
  'create_bill_series',
  'run_due_bill_series',
  // (c) A33, EBICS bank channel (spec §5/§6b, tripwire 4). `payment_batch_transmit` moves REAL-WORLD
  // money to the bank: it must never fire from a stored predicate, the exact reasoning `mark_batch_paid`
  // gives one line up. `bank_channel_connect` and `bank_channel_disconnect` are a key ceremony and its
  // emergency stop, deliberate and rare human acts that assert a comparison against a paper letter only
  // a human holds. `bank_sync` joins them with A36 (D-A36.10, on demand only): a sync holds the whole
  // process while it waits on the synchronous EBICS wire (up to 60 s per request), so nothing starts one
  // unattended. A37's managed sync rides the same verb and goes with it. D142 (28.09.2026) built the
  // daily fetch as an explicit branch of the till up tick, NOT a rule, so `bank_sync` stays here; and
  // `set_bank_sync_schedule` joins it (critic F4): it decides when the owner's statements are fetched
  // and who the unattended fetch runs as, so no stored rule may switch an owner's `off` back to `daily`.
  'payment_batch_transmit',
  'bank_channel_connect',
  'bank_channel_disconnect',
  'bank_sync',
  'set_bank_sync_schedule',
  // US-A22.9: it dials out, and the daily load is a branch of the tick with its own setting, so no stored rule fires it.
  'load_exchange_rates',
  // A36 §4.7 (D150): "nothing is missing in this gap" is a person's statement about the bank, made at
  // the button with a reason. A stored rule cannot know it, so neither the confirmation nor its
  // withdrawal ever fires unattended.
  'confirm_statement_gap',
  'revoke_statement_gap_confirmation',
  // (d) outside the tenant
  'create_workspace',
  'bootstrap_workspace',
  // A23's composite onboarding is leg (d) verbatim: pre-workspace, so `evaluateAndFire`'s tenant
  // overwrite binds nothing and a rule naming it would mint tenants (and seat owners in them)
  // outside the workspace it lives in. `archive_workspace` stays OFF this list deliberately: it is
  // a reversible per-tenant state flip the §H-TENANT overwrite fully binds, and A23 §6b names it an
  // accepted automation action.
  'onboard_client',
  'accept_invite',
  // (d) G04: `restore_backup` is pre-workspace (it MINTS the tenant, the `create_workspace` shape), so
  // `evaluateAndFire`'s §H-TENANT overwrite binds nothing and a rule naming it would mint a whole
  // workspace outside the one the rule lives in. Spec §6b fixed states it explicitly ("no OP8 rule may
  // name restore_backup"): minting a new workspace is a human act, and it is P8-staged besides.
  // `create_backup` and `export_workspace` stay automatable (spec §6b: scheduled backups are the
  // worked example); both are §H-TENANT-bound writes that add nothing to the ledger. `delete_backup`
  // stays automatable too (housekeeping over a file with no retention lock). `verify_backup` and
  // `get_api_catalog` are READS the fire path refuses structurally.
  'restore_backup',
  // (d) F02: `portal_quote_accept` is a pre-workspace TOKEN verb (the `accept_invite` shape): it takes
  // no `workspaceId`, so `evaluateAndFire`'s tenant overwrite binds NOTHING, and a rule naming it would
  // act on a grant's own workspace through a token, outside the workspace the rule lives in, ungated
  // (a pre-workspace verb resolves no capability). It authenticates by a single-use token a rule's
  // stored `action_input` cannot meaningfully hold anyway. `portal_grant_create`, `portal_grant_send`
  // and `portal_grant_revoke` stay automatable (spec §5/§6b names all three as accepted rule actions):
  // create mints a reversible draft grant (P8), send transmits NOTHING in the OSS core (OP4) and only
  // activates it, and revoke is a STOP direction (the `disable_automation_rule` reasoning). `portal_resolve`
  // is a READ the fire path refuses structurally.
  'portal_quote_accept',
  // (a)+(c) F03: a vendor grant's SCOPE is a revDSG Art. 6 data-minimisation decision (who may see a
  // supplier's own POs and payment status, and for how long), which spec §6b reserves for a human or
  // an explicit agent call, never a stored predicate firing at 03:00. `vendor_portal_grant` mints
  // that access and `vendor_portal_revoke` ends it; neither is an accepted automation action here
  // (spec §6b: "vendor_portal_grant and vendor_portal_revoke are deliberately not accepted automation
  // actions"). This diverges DELIBERATELY from F02, whose `portal_grant_create`/`portal_grant_revoke`
  // stay automatable: F03 makes a different data-minimisation call for the creditor audience and says
  // so. `vendor_portal_remittance_create` is NOT here: it is F03's ONE accepted automation action (the
  // §6b worked example), non-posting by construction and artifact-and-stop. The two token reads
  // (`vendor_portal_pos`, `vendor_portal_remittances`) are READS the fire path refuses structurally.
  'vendor_portal_grant',
  'vendor_portal_revoke',
  // (e) self-administration of the unattended subsystem
  'create_automation_rule',
  'update_automation_rule',
  'enable_automation_rule',
  'run_due_automations',
  'retry_automation_run',
  // (e) continued: A12's unattended generator (see the module note above; D66 keeps pause/resume/end out)
  'create_recurring_schedule',
  // D234 W3 (US-A12.16): a copy mints a generator, as create does.
  'duplicate_recurring_schedule',
  'update_recurring_schedule',
  'run_due_recurring',
  // (e) continued: B04's retainer tick, the `run_due_recurring` shape one capability over.
  // `retainer_run_due` re-drives a bulk generation loop over every active retainer, minting draft
  // invoices unattended, which is a human-or-cron act (the same leg D50 gated the automation and
  // recurring ticks for). `retainer_generate_invoice` and `retainer_close` stay automatable, exactly
  // as spec §5 states: a single-period generate is bounded and idempotent per period (the fee-draw
  // guard), and close is a stop button; create/update stay automatable as reversible configuration.
  'retainer_run_due',
  // (e) A21's auto-apply dial is a second unattended-money gate beside P8's rule approval: a rule
  // that can switch it ON lets a later `apply_qr_match` firing move money with no live `high`
  // score confirmation from any human, which is `enable_automation_rule` by another name.
  'set_qr_auto_apply',
  // E04's ALL THREE writes, by the cluster's own §6b inversion rather than by one of the six legs:
  // zero-egress specs are "fixed unless provably leak-safe", and E04 declares that
  // `automation_rules.action` may target NO `mail_*` write, because `mail_draft_write` sits one
  // hop from a channel that could transmit if any future action wrapped it carelessly, and the
  // only fully honest answer is not to expose the hook rather than to trust every action author
  // forever. `mail_connect` points TILL at Art. 321 material (a rule must never widen what is
  // indexed) and `mail_reindex` re-walks that material unattended; both are denied with it so the
  // cluster's automation surface is empty rather than merely narrow. E04 also emits NO automation
  // trigger event, so there is nothing mail-shaped to fire ON either. No data migration
  // accompanies these entries: the verbs land in the same commit, so no stored rule can predate
  // their denial. The four `mail_*` reads are READS the fire path refuses structurally.
  'mail_connect',
  'mail_reindex',
  'mail_draft_write',
  // E05's BOTH writes, the E04 §6b inversion one module over: `voice_build` re-reads the Art. 321
  // corpus and re-learns the voice unattended (a rule must never widen or refresh what the model
  // has been shown without a human deciding to), and `runtime_select` changes WHICH model produces
  // every future draft, which is exactly the agent-initiated change P8 exists to keep a human in
  // front of (spec §5 keeps `runtime.register` off the wire for the same reason). E05 emits no
  // automation trigger event either, so the cluster's automation surface stays empty rather than
  // merely narrow. The five `voice_*`/`runtime_*` reads are READS the fire path refuses
  // structurally.
  'voice_build',
  'runtime_select',
  // E06's BOTH writes, closing the cluster's §6b inversion: `draft_generate` delegates to the very
  // `writeMailDraft` whose denial two entries up this posture rests on, so a rule allowed to fire
  // the wrapper would make that entry decorative, and `draft_regenerate` is the same act again.
  // The E06 spec's original automation bullets were reconciled OUT on this ground (spec §6b,
  // 2026-08-05): the nightly-drafts use case runs as an AGENT calling `draft_generate` over MCP
  // under its own session, RBAC and the consent asymmetry, never as a stored template firing at
  // 03:00. E06 emits no automation trigger event either, so the cluster's automation surface stays
  // empty rather than merely narrow. The one E06 read is a READ the fire path refuses structurally.
  'draft_generate',
  'draft_regenerate',
  // (f) alters a payment destination (D65)
  'set_creditor_profile',
  // US-A11.36: which own account a new invoice names. A person's choice, never a rule's.
  'set_invoice_account',
  'update_bank_account',
  'set_creditor_bank_profile',
  // US-C00.H1: whose invoices a customer's money settles is a person's word, never a rule's.
  'contacts_set_head_office',
  // D237: confirming a waiting supplier IBAN is the act that makes it a payment destination.
  'confirm_creditor_iban',
  // (e) D343: agreeing to a higher credit limit is the second person's look; a rule that agrees is no second person.
  'contacts_decide_credit_limit',
  // (b) A22's period-end statutory valuation. `post_fx_revaluation` posts the OR Art. 960a
  // closing-rate revaluation of every open FC position and dates its own auto-reversal: a period-end
  // Bilanzstichtag act a human owns and confirms per occasion (Pattern P8, spec §6b), never a
  // template firing unattended at 03:00. `record_exchange_rate` stays automatable as §6b's accepted
  // action (a rule may feed a rate in); posting the revaluation off it is the step that is withheld,
  // the same shape A19 withholds `set_bank_opening_balance` from automation.
  'post_fx_revaluation',
  // (b) A38, Abgrenzungen und Rückstellungen: every write, the drafts included. An Abgrenzung or a
  // Rückstellung is a period-end judgement a human owns and confirms per occasion (OR 958b, 960e;
  // spec §5, §6b), and a rule that drafted one unattended would put a proposal into the close
  // nobody described. The reads stay automatable; the `post_fx_revaluation` posture for the rest.
  'accrual_create',
  'accrual_post',
  'accrual_reverse',
  'accrual_discard',
  'accrual_update',
  'provision_create',
  'provision_post',
  'provision_release',
  'provision_reverse',
  'provision_release_reverse',
  'provision_discard',
  'provision_update',
  // D129 Q2: the revert of that revaluation is the same period-end act in the other direction.
  'fx_revaluation_reverse',
  // (b) A38's MWST-Saldierung (D129 leg 2): the transfer of a FILED period's VAT balances to 2201,
  // admitted inside the filing lock under the §4.6 carve-out. A period-end act a human owns and
  // confirms per occasion (the `post_fx_revaluation` posture, spec §5: "a rule must never accrue,
  // provision or settle unattended"); the reads stay automatable.
  'vat_settlement_post',
  'vat_settlement_reverse',
  // (b) A34: `wage_journal_post` posts the month's aggregate wage journal into the live ledger
  // through A02 `postEntry`, a period-end statutory booking a human owns and confirms per occasion
  // (Pattern P8), never a template firing unattended at 03:00 (spec §5: "an auto-firing wage posting
  // is exactly the kind of unattended money write the P8 dial exists to prevent"). The
  // `post_fx_revaluation` / `approve_entry` shape. `payroll_handoff_export` stays automatable (a local
  // artifact, no posting) and `list_payroll_handoffs` is a read the fire path refuses structurally.
  'wage_journal_post',
  // (b) A34's undo (D171): it walks the posted wage journal back, a correction a person decides on a
  // specific month's booking (the `landed_cost_reverse` reasoning), never a rule firing unattended.
  'wage_journal_reverse',
  // (b) Q01 (D242): a payroll settlement posts a statement into the ledger, a booking a person confirms.
  'payroll_settlement_post',
  'payroll_accrual_post',
  // (c)+(f) Q02 (D242): `payroll_net_pay` and `payroll_advance_post` hand out a payment file and book the
  // money leaving the business for named people, a person's judgment per run (the `mark_batch_paid` shape);
  // `payroll_payout_profile_set` decides where a person's pay goes (D65 leg f, the `set_creditor_bank_profile`
  // shape). The slip store and the reads stay automatable.
  'payroll_net_pay',
  'payroll_advance_post',
  'payroll_payout_profile_set',
  // (c) Lohn US-Q02.9 (D282): settling a claim on a wage (a write-off, a repayment, the provider's carry) is a
  // person's judgment per claim, never a rule firing unattended.
  'payroll_claim_settle',
  // (b) Q04 L2 (D282): the wage-type catalogue and the statutory overrides decide which statutory deductions a
  // computed payroll makes (AHV, ALV, QST, the Lohnausweis Ziffer), a duty the employer owns; they are a person's
  // set-up and never a rule's (Q00 "Slices": each slice puts its writes on the denylist).
  'payroll_wagetype_set',
  'payroll_wagetype_retire',
  'payroll_statutory_set',
  // (b) Q04 L3: a person's pay, waivers and insurers, and the values a payroll year is computed with.
  'payroll_person_pay_set',
  'payroll_insurer_set',
  'payroll_year_open',
  // (b) Q04 L4: what each person is paid this month, its release and its correction, and the year values behind it.
  'payroll_run_create',
  'payroll_run_calculate',
  'payroll_run_review',
  'payroll_run_release',
  'payroll_run_correct',
  'payroll_run_post',
  'payroll_run_reverse',
  'payroll_run_pay',
  'payroll_run_discard',
  'payroll_ytd_import',
  // (b) Q04 L5: what the contributions of a whole year are computed with.
  'payroll_year_choices_set',
  // (e) A26's own oversight surface is the safety rail, and a rail a rule can operate is no rail.
  // `set_agent_dial` arms or disarms unattended agent execution: a rule flipping it to `auto` would
  // let the safety valve disable itself (§6b Fixed, verbatim). `approve_drafted_action` holds an
  // `ActionInvoker` and IS the second-actor review that makes draft-and-ask mean anything: a rule
  // firing it would collapse that separation, approving drafts with nobody looking. `reject_drafted_action`
  // is the other half of the same human decision on the inbox, and letting a rule silently discard
  // drafted actions would hide the agent's proposals from the person meant to see them. All three are
  // owner-only (`manage_agent_dial`) anyway, so only an owner-authored rule could ever reach them,
  // which is exactly the case this denial closes.
  'set_agent_dial',
  'approve_drafted_action',
  'reject_drafted_action',
  // (e) A35's two human-side writes over the same surface. `agent_ask` is a person speaking to their
  // books through the composer: a rule asking questions on a schedule would manufacture conversation
  // turns nobody had, polluting the one record meant to show what actually happened. `agent_prose_delete`
  // erases the user's own words (D90 D-5): an unattended eraser of a conversation record is the exact
  // opposite of an oversight surface.
  'agent_ask',
  'agent_prose_delete',
  // (b)+(c) G09, the migration harness. Committing a foreign book into the real ledger, reversing
  // it, or discarding a migration are human acts, mirroring D65/D77 and G04 §6b's exclusion of
  // restore_backup. `migration_commit_step` posts the opening position into the live books (leg b,
  // a statutory Eröffnungsbilanz a human owns); `migration_record_approval` IS the human sign-off
  // that gates a money-path commit, and a stored rule approving its own check hash at 03:00 is the
  // "self-review fails toward whatever fired last" failure the approval exists to prevent (leg c on
  // a money judgment, the A25 `approve_entry` shape one family over); `migration_rollback_step`
  // posts reversing entries against the live ledger and `migration_abandon_plan` discards a plan
  // that has moved the books. `migration_create_plan`, `migration_set_scope` and
  // `migration_trial_load_step` stay automatable (§6b: a rule that trial-loads a plan on `planned`
  // is the plausible one): none touches the live books, trial-load writes only the Testmandant.
  'migration_commit_step',
  'migration_record_approval',
  'migration_rollback_step',
  'migration_abandon_plan',
  // G18 R4: `migration_close_plan` moves a plan live -> closed, the recorded human judgment that the
  // übernahme is finished (US-G18.6). A rule closing a plan at 03:00 would declare a cutover done
  // that no person confirmed: it is the same class as commit/rollback/abandon above (a human act with
  // a confirm gate), and a denied verb cannot be an automation action.
  'migration_close_plan',
  // G11 Eröffnungsprüfung. `migration_declare_control_total` states what the OLD SYSTEM said, the
  // Inventar of the opening position (OR 958c Abs. 2): a stored rule declaring expectations
  // unattended would manufacture the very evidence the check exists to demand, the leg-c shape
  // `migration_record_approval` above already names, and US-G11.5 gives the story to the operator
  // personas alone. `migration_waive_control` IS the human judgment that sets a control aside: a
  // rule waiving controls at 03:00 is a silent waiver with a stored excuse, and a silent waiver is
  // a deleted control (spec §6b Fixed). `migration_check_step` deliberately STAYS automatable:
  // re-running a check is safe and idempotent, and spec §6b names it as the accepted automation
  // action (a rule that re-checks a plan nightly can only surface facts, never assert or bury one).
  'migration_declare_control_total',
  'migration_waive_control',
  // G21 open-items migration. `import_open_items` posts an opening AR/AP position into the live books
  // as origin=migrated documents/bills (leg b, the statutory Eröffnungsbilanz a human owns, the
  // `migration_commit_step` reasoning): a rule importing an opening position unattended is the exact
  // failure the commit gate exists to prevent. `preview_open_items` STAYS automatable (it writes
  // nothing; re-previewing a batch can only surface facts, the `migration_check_step` shape).
  'import_open_items',
  // G13 GL archive (spec §5/§6b). `gl_archive_purge` destroys records: even lawfully, after the
  // OR 958f retention has run out, destruction is a HUMAN act with a recorded reason, the exact
  // shape of G04's excluded restore_backup one family over; a rule purging history at 03:00 is
  // the failure the confirm gate exists to prevent, and a denied verb cannot be its action.
  // `gl_archive_import` is denied for the same reason its G09 twin is: the archive arrives through
  // `migration_commit_step` (denied above, leg b/c), and letting a rule call the import DIRECTLY
  // would be a side door around that commit gate. G13 accepts no automation actions at all (§6b);
  // its two events (`migration.archive_imported` / `migration.archive_purged`) are for REACTING.
  'gl_archive_import',
  'gl_archive_purge',
  // G12 Testmandant (spec §5/§6b). `go_productive` mints real books out of a trial, the least
  // reversible act in the product, and `discard_testmandant` hard-deletes a workspace: both are
  // HUMAN acts, the exact shape of G04's excluded restore_backup one family over (D65's principle).
  // A rule going productive or discarding a trial at 03:00 is the failure the type-to-confirm and the
  // confirm gate exist to prevent. `migration_create_testmandant` deliberately STAYS automatable
  // (spec §6b): a rule that provisions a Testmandant on a `planned` plan only creates a disposable
  // workspace, it asserts nothing and destroys nothing.
  'go_productive',
  'discard_testmandant',
  // The orphan exit is the same hard delete of a trial workspace: a human act behind a confirm.
  'discard_orphan_testmandant',
  // G03 (spec §6b): the demo pair. `create_demo_workspace` is leg (d) verbatim (pre-workspace, no
  // `workspaceId`, so `evaluateAndFire`'s tenant overwrite binds nothing and a rule naming it would
  // mint tenants outside the workspace it lives in, the `create_workspace`/`onboard_client` shape).
  // `discard_demo_workspace` hard-deletes a workspace: the `discard_testmandant` reasoning verbatim,
  // a human evaluation act behind a confirm gate, never a stored predicate firing at 03:00.
  // `advance_onboarding_step` deliberately STAYS automatable: an absolute GUI resume pointer that
  // asserts nothing, destroys nothing and gates nothing.
  'create_demo_workspace',
  'discard_demo_workspace',
  // (a) B00's hard delete, the `delete_item` shape: a draft project (and its draft phases) erased
  // with no reversing verb. Every other B00 write stays automatable, which is spec §6b's accepted
  // list (`project_update`, `project_set_status`, `project_phase_add`, `project_phase_done`) plus
  // the harmless `project_create`: a status change is reversible through the machine itself and the
  // reopen leg is A24-gated and audit-logged, so a rule cannot move anything a human cannot see and
  // undo.
  'project_delete',
  // D239 (pj-perm-reopen): reopening a closed project is a person's act with a reason, never a stored rule.
  'project_reopen',
  // (a) D236 ek-list-delete: the hard delete of a draft order and its lines (purchasing.allow_delete_draft, off),
  // the `project_delete` shape: no verb brings the order back, so a stored predicate never fires it.
  'po_delete',
  // (a) D235 W5 (C01 US-C01.11, .19): the deal erase pair, each off by its own setting. A hard delete and a merge
  // with no unmerge are human acts, never a stored predicate firing at 03:00 (C01 §10).
  'deals_delete',
  'deals_merge',
  // (b) D01's period-end statutory acts (spec §5/§6b), the `post_fx_revaluation` shape. `stock_run_valuation`
  // posts the OR Art. 960c inventory delta through A02 at a Bilanzstichtag and reverses the prior run:
  // a human owns and confirms the valuation per occasion (P8), never a template at 03:00.
  // `stock_stocktake_commit` seals the OR 958c Abs. 2 Bestandesnachweis and mints the counted
  // adjustments: the count is a physical human act, and a rule committing it would file an Inventar
  // nobody performed. Every other D01 write stays automatable (§6b): `stock_move` and
  // `stock_location_upsert` are the accepted actions, so a low-stock rule can draft a movement.
  'stock_run_valuation',
  'stock_stocktake_commit',
  // (b) J06's valuation run (Lager lg-val-automatable, decision e17, 24.11.2026): `inventory_valuation_post`
  // books the OR 960c stock change into the ledger at a Bilanzstichtag and `inventory_valuation_reverse`
  // walks it back. The `stock_run_valuation` reasoning, now for the run that actually posts: a person
  // confirms the valuation per occasion, never a stored rule.
  'inventory_valuation_post',
  'inventory_valuation_reverse',
  // The same for the acts that decide what the run books: writing stock down, and taking a write-down back, is a
  // person's judgement of what the goods will still bring.
  'inventory_writedown_set',
  'inventory_writedown_release',
  // The answer to an old book is the same judgement for every item at once, and an opening run books the stock's value.
  'inventory_writedown_takeover',
  'inventory_valuation_opening',
  // J04's enhanced stocktake commit, the `stock_stocktake_commit` shape exactly: it seals the OR 958c
  // Abs. 2 Bestandesnachweis and mints every counted variance as an OP13 / J02 adjustment. The count
  // is a physical human act, so a rule committing it unattended would file an Inventur nobody
  // performed and move on-hand no person confirmed. Every OTHER J04 write STAYS automatable (an agent
  // may open a cycle-count session, record counts and request a recount from a scanner feed): only the
  // commit, the one act that mints stock and files the statutory count, belongs to a person.
  'inventory_stocktake_commit',
  // (b)+(c) D02's 3-way match (spec §5/§6b, tripwire #3). `match_bill` is the money-judgment control
  // activity of purchasing: matching a Vorsteuer-bearing vendor bill against what was ordered and
  // received, with an `override` that FORCES a match past the tolerance gate. A stored rule's
  // `action_input` is caller input, so a rule author could set `override:true` once and settle every
  // future over-tolerance bill unattended, which is exactly the internal control the whole module
  // exists to provide (the A25 `approve_entry` / A21 `apply_qr_match` shape one family over). It is
  // excluded from OP8's accepted-actions allowlist by name: D02 accepts only `po_send`,
  // `receipt_record`, `po_close_short` and `po_cancel` as rule actions (all reversible, none a money
  // judgment), and the override additionally needs `post` INSIDE the engine, which a firing runs
  // against the rule author's A24 but which the denylist forecloses before that even matters.
  'match_bill',
  // (b) I02's reversal (owner decision, 11.08.2026), the `stock_stocktake_commit` shape one family
  // over. `goods_receipt_reverse` is the ONE I02 verb that REMOVES quantity that was already
  // recognised: it writes compensating J02 movements, negative trail rows and a `received_qty`
  // rollback, and it is the only I02 write whose effect a later reader cannot distinguish from
  // "the goods never arrived". A stored predicate firing that at 03:00 would silently un-receive
  // stock a human had already accepted, and the refusal it depends on (`line_already_billed`) only
  // covers the case where I04 got there first.
  //
  // Every OTHER I02 write deliberately STAYS automatable, and that is the point of the capability
  // rather than an oversight: agent-native receiving from an ASN feed, a scanner event or a supplier
  // portal is US-I02.6, and each of those acts is self-correcting. `goods_receipt_create` and
  // `_upsert_lines` touch no stock at all (a draft is inert), `_post` and `_accept_lines` ADD
  // quantity that a human can see on the receipt and undo through this very verb, `_reject_lines`
  // and `_cancel` remove nothing that ever existed, and `_set_config` is plain policy. The
  // asymmetry is exactly the one the D01 pair draws: a rule may draft and record a movement, but the
  // act that walks a recognised quantity back belongs to a person.
  'goods_receipt_reverse',
  // (b) I03's confirm and reverse (the `match_bill` / `goods_receipt_reverse` shape). Confirming a
  // landed-cost allocation POSTS a balanced A02 entry that lifts the inventory figure on the balance
  // sheet and decides what enters OR 960 acquisition cost: a money judgment a stored rule must not
  // make at 03:00 (the same class as `match_bill`, which also needs `post` inside the engine). Its
  // reverse walks that posting back and is the one act whose effect a later reader cannot distinguish
  // from "the cost was never capitalised" (the `goods_receipt_reverse` reasoning). The DRAFT verbs
  // (`landed_cost_voucher_create` and the reads) touch no money and stay automatable, so an
  // agent-native pipeline can still collect the costs and propose the allocation a human confirms.
  'landed_cost_allocate_confirm',
  'landed_cost_reverse',
  // (b) E02's reverse (D168). The four E02 verbs the spec names as rule actions stay automatable (the
  // block comment above says why); the reverse is not one of them. It walks a posted liability back
  // and closes the claim for good, a correction a person decides on a specific wrong booking, the
  // `landed_cost_reverse` reasoning one family over.
  'expense_claim_reverse',
  // (b) A15's fee reverse (D169). The three run verbs stay automatable (spec §5, D70); the reverse is
  // not one of them. It walks a posted receivable and its output VAT back, a correction a person
  // decides on a specific fee (a waiver, a mistake), the `landed_cost_reverse` reasoning.
  'dunning_fee_reverse',
  // (a) D254 item 5: a person records that a reminder letter went into the post. The record is append-only and no
  // verb takes it back, and a rule cannot know an envelope left: person only in the engine besides.
  'mark_dunning_letter_posted',
  // (b) the asset register's undo (D170). The forward asset verbs stay automatable; the undo walks a
  // posted acquisition, capitalisation, opening or disposal back and can close the asset for good, a
  // correction a person decides on a specific wrong booking, the `landed_cost_reverse` reasoning.
  'asset_transaction_reverse',
  // (f)+(e) M02's two publish dials, the egress-consent shape one family over from `set_creditor_profile`
  // and `set_agent_dial`. `sync_publish_enable` turns ON any egress of the ledger from the local file
  // (the one act that starts the publish stream leaving the machine), and `sync_publish_disable` is its
  // emergency stop: a rail a rule can operate is no rail, so neither may fire from a stored predicate.
  // Enabling is a workspace-owner CONSENT act (§I, spec §6b Fixed: publishing default OFF, egress is
  // consent), and letting a rule flip it at 03:00 would falsify the local-first posture for an install
  // whose owner never chose to publish. Both are owner-only (`manage_sync`) anyway, so only an
  // owner-authored rule could ever reach them, which is exactly the case this denial closes. The four
  // stream READS (`get_sync_contract`, `sync_stream_read`, `sync_artifact_read`, `sync_stream_status`)
  // are reads the fire path refuses structurally.
  'sync_publish_enable',
  'sync_publish_disable',
  // (b)+(a) G20 implementation projects (spec §5/§6b). `implementation_signoff_record` is the HUMAN
  // half of an act: every sign-off kind (conversion_date, go_nogo, rollback_trigger, source_cancellation,
  // ...) is a person's signature the safety case rests on, so a rule signing at 03:00 would forge the
  // one thing the agent/human split exists to keep human (the `migration_record_approval` leg-c/b shape).
  // `implementation_project_close` seals the implementation as finished, requiring the Stabilisierung
  // exit and the closing sign-offs: a rule closing a project would declare a cutover done that no person
  // confirmed (the `migration_close_plan` reasoning one family over). A denied verb cannot be an
  // automation action. Every OTHER G20 write STAYS automatable (§6b): a rule may instantiate the runbook
  // when a project is created, set a task, record a decision, declare figures or re-run a parallel check,
  // because none signs, closes or moves money.
  'implementation_signoff_record',
  'implementation_project_close',
  // (e)+(a) N00, the environment landscape (D126). All four env_* writes administer the host-level
  // landscape, the leg-(e) shape (`set_agent_dial` / `sync_publish_enable` one register over: a rail a
  // rule can operate is no rail). `env_reset` and `env_delete` are additionally leg (a): a reset
  // rebuilds a data root and a delete removes one, and a rule firing either at 03:00 would silently
  // wipe an environment, the exact failure the concept names ("a scheduled agent must never silently
  // wipe an environment"). `env_create` provisions a data root and `env_switch` redirects the whole
  // face to a different environment: both reshape the landscape unattended. All four still EMIT their
  // events above, so a rule may react to a landscape change (e.g. a notification) without being able
  // to cause one, the `go_productive` / `mark_batch_paid` shape. `env.copy` and its overrides land on
  // this list in Phase B. No data migration accompanies these: the verbs land in the same commit, so
  // no stored rule can predate their denial.
  'env_create',
  'env_switch',
  'env_rename',
  'env_reset',
  'env_delete',
  // env_copy (Phase B) and its overrides: a rule that fired a copy at 03:00 would move real client data
  // across a trust boundary unattended (and, with the owner-only retain override, live access secrets).
  // Denylisted like its siblings; a "skill/workflow from us" still invokes it interactively under the
  // owner`s seat. It EMITS `environment.copied` (events.ts), so a rule may react to a copy, never cause one.
  'env_copy',
  // (c) A39, the bank inbox (spec A39 §3, D-A39.5), one appended block. `book_bank_line` settles an
  // invoice, a bill or a payment run, or books a bank fact to accounts: a judgment about whose money
  // moved (D77's leg (c), the `apply_qr_match` reasoning verbatim). `reopen_bank_line` reverses money
  // and `ignore_bank_line` decides that a line counts elsewhere, the same judgment in reverse.
  'book_bank_line',
  'reopen_bank_line',
  'ignore_bank_line',
  // D144 (A39 §12): `suggest_bank_lines` consults the local decision model and records what it said.
  // A model nobody asked is a model nobody watches: a person or an agent asks, a stored rule never does.
  'suggest_bank_lines',
  // D167 (A39 §13.1): a standard decides what every later line of a counterparty is proposed booked to,
  // `sure`, so the bulk button books it. Setting or clearing one is the person's judgment about future
  // bank facts (leg (c)); a stored rule never makes it.
  'set_bank_standard',
  'clear_bank_standard',
  // N03 (critic, finding 5): the rule miner is the unattended subsystem's own job (the scheduler runs it once
  // a Swiss day, leg (e)); a stored rule firing it would rescan the whole lookback at the rule's cadence.
  'mine_rules',
  // (c)+(e) A39 critic round 1 (A39-3/A39-4), ONE rule for unattended money movement: a stored rule never
  // DECIDES A BANK FACT. `create_entry_for_txn` and `confirm_match` are, since A39, wrappers that decide a
  // bank line exactly as `book_bank_line` does (probe p7: a rule booked every imported line as revenue
  // with UST81, unattended). A20 §0 note 4's stance ("the primitive stays automatable, so denying the
  // convenience form is decorative") held while a line had no single state; it no longer does.
  // `record_incoming_credit` asserts that money ARRIVED, a bank fact no stored predicate can know (the
  // `mark_batch_paid` reasoning; probe p9). `import_camt` asserts a whole statement of bank facts from a
  // stored template. The EBICS fetch, A33's `bank_sync`, is on demand only since A36 and denied above.
  // `set_write_off_threshold` bounds every one-click forgiveness (A39-6): a stored rule raising it
  // loosens an unattended settlement bound, the `set_qr_auto_apply` shape.
  'create_entry_for_txn',
  'confirm_match',
  'record_incoming_credit',
  'import_camt',
  // A36 §4.7 (D150): the multi-file hand repair is `import_camt` repeated, so it is denied with it.
  'import_camt_files',
  // D178 (A20 §11.4): the one statement door for camt, MT940 and CSV asserts bank facts exactly as
  // `import_camt` does; saving a CSV mapping decides which column a later import reads as the amount or
  // the date (a swapped debit and credit column is a wrong bank fact on every line), so a stored rule
  // makes neither.
  'import_bank_statement',
  'set_bank_csv_mapping',
  // D185: a settlement import asserts a whole file of processor facts and books them; its template decides
  // where every later settlement entry goes. A stored rule makes neither (legs (c) and (e)).
  'import_settlement',
  'set_settlement_template',
  // A43 §2: the table mapping decides which cell is an amount, a kind and an id of every later table (leg (c)).
  'set_settlement_table_mapping',
  // D198: the pull asserts a feed's processor facts and books them (legs (c) and (e), as the import); a
  // source decides where those facts come from and stores a credential.
  'pull_settlement',
  'set_settlement_source',
  // D216 W3: booking a payout's parts asserts the feed's processor facts and books them (legs (c) and (e)).
  'book_settlement_payout',
  // D198 re-cut R6: whether a settlement event is a test, booked elsewhere or not to book is a person's
  // judgment with an audited reason, never a rule's (legs (c) and (e), like the import).
  'resolve_settlement_event',
  // A42: whether an event is booked or ignored is a person's answer in the Umsatz review, never a rule's.
  'set_settlement_event_ignored',
  // A43 §2a: what a second reading of a source is, is a person's answer.
  'state_settlement_reading',
  'answer_settlement_rows',
  // A43 §2b: whether a sale pays an invoice is a person's answer.
  'answer_settlement_sale',
  'state_settlement_numbers',
  // A43 §2c: whether one source shows the payments of another is a person's answer.
  'state_settlement_pair',
  // A43 §2d: it books turnover, and the click is a person's.
  'book_settlement_sales',
  // D178 point 19: whether a line is a duplicate is the person's judgment (the owner's decision), never a rule's.
  'resolve_possible_duplicate',
  'set_write_off_threshold',
  // (c)+(e) A39 critic round 2 (A39R2-5, OWNER DECISION 25.09.2026): a stored rule never moves a bank
  // ledger. The round-1 exemption of `record_payment` ("the author typed every figure") was false: G01
  // templates bind EVENT data, so a rule on `invoice.issued` settled every invoice into the bank with no
  // money arriving (probe q5). Recording, allocating or reversing a payment, and the Bankkonto opening
  // balance, are denied outright; every other posting a firing makes is checked AT FIRE TIME by the
  // automation invoker (`src/api/registry.ts`, `automationInvokerFor`): a firing that posts any leg onto a
  // Bankkonto's ledger account is rolled back and refused. A plain `post_entry` without a bank leg stays
  // automatable.
  'record_payment',
  'allocate_payment',
  'release_payment_allocation',
  'reverse_payment',
  'set_bank_opening_balance',
  // (e) D172, the workspace settings registry: a setting decides how TILL behaves for everyone in the
  // workspace, the automation that would fire it included. A stored rule rewriting the settings it runs
  // under administers the unattended subsystem itself, the `set_qr_auto_apply` / `set_write_off_threshold`
  // shape. Both directions are denied (a reset can loosen as much as a set). The verbs land in this
  // commit, so no stored rule can predate the denial and no data migration accompanies it.
  'settings_set',
  'settings_reset',
  // (e) G23 (D230): a form layout and a configuration package are the workspace's setup, the D172 settings
  // reasoning; config_apply is person only besides. The verbs land in this commit, so no stored rule can
  // predate the denial and no data migration accompanies it.
  'forms_set',
  'forms_reset',
  'config_apply',
  // (e) G24 K1: taking a configuration change set back rewrites the setup a rule runs under, the D172 settings
  // reasoning, and US-G24.4 makes it a person's or the governed agent's act, never an unattended one. The verb lands
  // in this commit, so no stored rule can predate the denial and no data migration accompanies it.
  'config_revert',
  // (d) D178 point 7, the per-person preferences: a `person`-scope preference (the colour scheme, the
  // density) is ONE value for the actor in every workspace of the book, so a rule firing the write reaches
  // beyond the tenant it lives in and the fire path's tenant overwrite cannot bind it. A stored rule has no
  // business rearranging a person's Studio either way. Both directions are denied; the verbs land in this
  // commit, so no stored rule can predate the denial and no data migration accompanies it.
  // turnover-2: what everyone sees first on the Umsatz page is a setting (leg (e)).
  'turnover_start_set',
  'prefs_set',
  'prefs_reset',
  // (c), (d) M01 US-M01.10 (D278.7), the instance table: an instance key holds for every company on the install, so
  // a rule firing it reaches beyond the tenant it lives in, and instance.admins decides who administers the instance.
  // Both verbs are person only besides. They land in this commit, so no stored rule can predate the denial.
  'instance_settings_set',
  'instance_settings_reset',
  // (c), (d) M01 US-M01.46 to .48: an instance role says who reads and administers every company's install, and an
  // entry gives it to a person. All four are a full instance admin's act; they land here with the verbs.
  'instance_role_define',
  'instance_role_retire',
  'instance_role_assign',
  'instance_role_unassign',
  // (c) N02 (D183): a drop link is an invitation for a person to put a Beleg on a booking. A stored rule
  // minting links unattended would hand out such invitations with nobody asking for one (spec §7).
  'files_drop_link',
  // (e) N00, the Hausbuch: the house notes are the rules agents run under, read first in every session's
  // brief. A stored rule rewriting or archiving them administers the unattended subsystem itself, the
  // D172 `settings_set` reasoning. Both directions are denied; the verbs land in this commit, so no stored
  // rule can predate the denial and no data migration accompanies it.
  'hausbuch_note_set',
  'hausbuch_note_archive',
  // --- R01, the Kassenbuch (D243). Denied verbs between this banner and its end marker. -------------------------------------------------
  // A cash entry records money a person handled at the Kasse (ESTV MWST-Info 16 Ziff. 1.6.3: from whom, to whom,
  // what for): a stored rule firing it unattended would book cash nobody counted, the `record_payment` reasoning.
  // The import books a person's file. The Gründe are the cash book's configuration, the `hausbuch_note_set`
  // reasoning. The verbs land in this commit, so no stored rule can predate the denial.
  'book_cash_entry',
  'import_cash_book',
  'set_cash_reason',
  'archive_cash_reason',
  // (R01 end)

  // --- R02, Kassensturz und Tagesabschluss (D243). Denied verbs between this banner and its end marker. -------------------------------------------------
  // ka-mcp-denylist (k14): counting the cash and closing a Kassentag are a person's act. A count states what a
  // person found in the drawer and books its difference; a confirmation is the second person's word; a close seals
  // a day against further posting and issues a numbered Z report; a reopen undoes that seal. A stored rule doing
  // any of them would book a figure nobody counted or seal a day nobody looked at. All four are denied.
  'record_cash_count',
  'confirm_cash_count',
  'reverse_cash_count',
  'close_cash_day',
  'reopen_cash_day',
  // (R02 end)

  // --- R03, the Tagesumsatz (D243). Denied verbs between this banner and its end marker. -------------------------------------------------
  // (b) ka-mcp-denylist: the day's takings are the register recap a person owes the books (MI 16 Ziff. 1.6.3); a
  // stored rule firing at 03:00 would book a day nobody counted. A rule may react to cash.takings_posted, never cause it.
  'post_cash_takings',
  // (R03 end)

  // --- R04, the counter sale, receipts and returns (D243). Denied verbs between this banner and its end marker. -------------------------------------------------
  // A rule never rings up a sale, pays back a return or voids a sale unattended: money changes hands at the
  // counter only with a person in front of it, and a sale no person made is a receipt "outside the till" (BVGer
  // A-5892/2018 E. 3.1). Nor does it mail a receipt (an outward send to a customer). The reprint, the fiscal
  // signature (a plugin's own call) and the payment Quittung move no money and stay automatable.
  'pos_sale_post',
  'pos_refund_post',
  'pos_sale_void',
  'pos_receipt_email',
  // (R04 end)

  // --- R05, vouchers (D243). Denied verbs between this banner and its end marker. -------------------------------------------------
  // (b) a voucher sale books money a customer handed over; a rule has no customer in front of it.
  'sell_voucher',
  // (b) containers a customer brought back, or never will: only a person knows; no rule pays or keeps a deposit (US-J02.10).
  'container_return',
  'container_keep',
  // (R05 end)

  // --- R06, several Kassen, people and rights (D243). Denied verbs between this banner and its end marker. -------------------------------------------------
  // `transfer_cash` asserts that cash physically moved from one Kasse to another, a fact no stored
  // predicate can know (the `record_incoming_credit` reasoning, leg (c)). The Kasse set-up verbs stay
  // automatable: they post nothing and a person sees every Kasse on the Kassen tab.
  'transfer_cash',
  // (R06 end)

  // --- R07, reports, procedure and agent (D243). Denied verbs between this banner and its end marker. -------------------------------------------------
  // (R07 end)

  // (e) N01: the batch verbs and the dispatcher hold the governed dispatch (`governedRun`), the
  // `run_due_automations` shape: a stored rule firing one would re-drive many acts, or any verb by name,
  // from inside a firing. The batch approval is the oversight surface itself (`approve_drafted_action`).
  // The verbs land in this commit, so no stored rule can predate the denial and no data migration
  // accompanies it.
  'book_bank_lines',
  'post_entries',
  'approve_drafted_actions',
  // D196 item 9: the batch reject dispatches `reject_drafted_action` per id, the other half of the same
  // human decision (a rule silently discarding Vorschläge would hide them from the person meant to see them).
  'reject_drafted_actions',
  // Picks u3 and u4 (23.12.2026): taking several bookings back re-drives one reversal per item, a person's look at what
  // was booked; a rule firing it would undo the books unseen.
  'undo_bookings',
  'call_tool',
  // (e) N04 (D183 §7): earned autonomy administers the unattended subsystem itself. A grant lets a rule book
  // with no person looking, and a Dauerbuchung schedule books (or proposes) on its own; a stored rule
  // granting, revoking or scheduling them would arm or disarm unattended booking with nobody deciding. The
  // stop and "Gesehen" ride along: switching a person's autopilot off or closing their digest is theirs.
  // The verbs land in this commit, so no stored rule can predate the denial.
  'grant_rule_autobook',
  'set_rule_autobook_ceiling',
  // G04 item 18: the same grant after a restore, and the list a person reads of what the agent might do before it.
  'switch_on_restored_autobook',
  'apply_restored_agent_powers',
  'leave_restored_agent_powers_off',
  'reopen_restored_agent_powers',
  'revoke_rule_autobook',
  'set_vorlage_schedule',
  'clear_vorlage_schedule',
  'autopilot_mark_seen',
  // O00 (D199): the What's new marker belongs to the install, not the tenant a rule lives in (leg (d)).
  'whats_new_mark_seen',
  // O01 §2d: the install of a repair belongs to the install and to a person at it: no rule starts or stops it (leg (d)).
  'repair_install_start',
  'repair_install_cancel',
  // (e) A41.3 re-cut v2 (D184): which receipt is a bank line's Beleg, and which receipt figures are trusted,
  // decide what an unattended booking may rest on (I-B, I-F). They are a person's acts, human-only in the
  // engine; a stored rule assigning, releasing or vouching for a receipt would arm autobook with nobody
  // deciding. The verbs land in this commit, so no stored rule can predate the denial.
  'assign_beleg',
  'release_beleg',
  'assign_beleg_file',
  'confirm_capture_figures',
  // (a, c) P00 (D229): the shop module's outward acts. Connecting stores a person's app credentials (leg (c)); a push
  // writes the public shop and a disconnect deletes the credential, neither undone by another verb (leg (a)). The
  // verbs land in this commit, so no stored rule can predate the denial and no data migration accompanies it.
  'shop_connect_shopify',
  'shop_push',
  'shop_disconnect',
  // (e) D236 Einkauf (REQ): the Einkauf scheduler step, the `retainer_run_due` shape: a bulk loop over every
  // reorder line and short sales-order line, minting drafts unattended, which is a human-or-cron act. The
  // single-supplier `po_draft_from_candidates` stays automatable (bounded, drafts only, never sends).
  'procurement_run_due',
  // (b) D236 Einkauf, match slice (ek-match-auto): overriding a match past its tolerance and reversing one are
  // money judgments on a Vorsteuer-bearing bill (the `match_bill` reasoning above), so judgement on money stays
  // with a person. `match_three_way_create` stays automatable: inside the tolerance it decides nothing.
  'match_three_way_override',
  'match_three_way_reverse',
  // (b) D236 Einkauf (A55 supplier returns): the reversal puts goods back into stock and takes the quantity off the
  // order again, the one return act a later reader cannot tell from "nothing was sent back" (the
  // `goods_receipt_reverse` reasoning). Create, send, link and close stay automatable: each adds a fact a person can
  // see and undo.
  'supplier_return_reverse',
  // (b) D353: the supplier's yes. It lifts the refusal of the send, and a rule has nobody who heard it.
  'supplier_return_agree',
  // (d) what would act beyond the rule's own company
  ...ACTS_BEYOND_COMPANY,
]);

/**
 * THE LEG TAGS, as data (D156 point 3, 10.10.2026). The criterion above was prose only, so nothing
 * outside this file could ask "which of these cannot be undone". The agent approval dial now does:
 * `test/agent/dial-covers-irreversible.test.mjs` holds every leg (a) and leg (f) verb either governed
 * by the dial or excluded in writing (`NOT_DIAL_GOVERNED`, `src/core/agent/dialMap.ts`).
 *
 * Each tag restates the leg the block comment above already names for the entry. Where a block names
 * no letter, the tag is the leg its own reasoning describes, and the line says so:
 *  - `zero-egress` is not one of the six legs: it is the E04/E05/E06 cluster inversion ("fixed
 *    unless provably leak-safe"), named as such above;
 *  - G12/G03 discards and G13's purge hard-delete a workspace or archive data: leg (a);
 *  - `go_productive`, "the least reversible act in the product": leg (a);
 *  - `agent_prose_delete` erases the user's words with no way back: (a) beside its (e);
 *  - `env_copy` replaces the target environment's data: (a) beside its siblings' (e);
 *  - `migration_close_plan`, "the same class as commit/rollback/abandon": (b)+(c);
 *  - `confirm_statement_gap` and its withdrawal, a person's statement about the bank: (c);
 *  - `suggest_bank_lines` (D144) drives the local decision model unattended: (e).
 * `test/automation/denylist-legs.test.mjs` holds the keys equal to `NOT_AUTOMATABLE`, so a verb
 * added to the set without a tag fails there.
 */
export type DenylistLeg = 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'zero-egress';

export const DENYLIST_LEGS: readonly DenylistLeg[] = ['a', 'b', 'c', 'd', 'e', 'f', 'zero-egress'];

export const NOT_AUTOMATABLE_LEGS: Readonly<Record<string, readonly DenylistLeg[]>> = {
  // (a) irreversible
  contacts_merge: ['a'],
  contacts_anonymise: ['a'],
  delete_account: ['a'],
  delete_cost_center: ['a'],
  delete_draft: ['a'],
  delete_opening_draft: ['a'],
  delete_item: ['a'],
  deals_delete: ['a'],
  deals_merge: ['a'],
  item_categories_delete: ['a'],
  line_set_delete: ['a'],
  contact_template_delete: ['a'],
  price_lists_delete: ['a'],
  price_lists_unset_price: ['a'],
  files_delete: ['a'],
  sign_requests_delete_draft: ['a'],
  time_delete: ['a'],
  close_year: ['a'],
  // (b) statutory acts a human owns
  vat_mark_filed: ['b'],
  vat_saldo_declaration_basis: ['b'],
  vat_due_extend: ['b'],
  vat_box_add: ['b'],
  vat_box_remove: ['b'],
  vat_filing_rhythm_set: ['b'],
  state_reversal_method: ['b'],
  vat_mark_paid: ['b'],
  vat_no_code_state: ['b'],
  unlock_period: ['b'],
  time_reopen: ['b'],
  approve_entry: ['b'],
  approve_entries: ['b'],
  unflag_entry: ['b'],
  // (c) who may act, and the money judgments (D77)
  revoke_member: ['c'],
  set_role: ['c'],
  define_role: ['c'],
  invite_member: ['c'],
  // Verwaltung rebuild unit 2: the four access writes the M4 finding found missing.
  set_member_suspended: ['c'],
  set_member_expiry: ['c'],
  set_role_action_rights: ['c'],
  set_role_area: ['c'],
  copy_role: ['c'],
  set_members: ['c'],
  archive_role: ['c'],
  mint_api_token: ['c'],
  revoke_api_token: ['c'],
  apply_qr_match: ['c'],
  override_qr_match: ['c'],
  mark_batch_paid: ['c'],
  payroll_net_pay: ['c'],
  payroll_advance_post: ['c'],
  payroll_claim_settle: ['c'],
  release_payment_batch: ['c'],
  mark_payment_advice_sent: ['c'],
  approve_vendor_bill: ['c'],
  import_pain002: ['c'],
  create_bill_series: ['e'],
  run_due_bill_series: ['e'],
  payment_batch_transmit: ['c'],
  bank_channel_connect: ['c'],
  bank_channel_disconnect: ['c'],
  bank_sync: ['c'],
  load_exchange_rates: ['c'],
  set_bank_sync_schedule: ['c'],
  confirm_statement_gap: ['c'],
  revoke_statement_gap_confirmation: ['c'],
  // (d) outside the tenant
  create_workspace: ['d'],
  bootstrap_workspace: ['d'],
  onboard_client: ['d'],
  accept_invite: ['d'],
  restore_backup: ['d'],
  portal_quote_accept: ['d'],
  // (a)+(c) F03's vendor grant pair, as its block names them
  vendor_portal_grant: ['a', 'c'],
  vendor_portal_revoke: ['a', 'c'],
  // (e) the unattended subsystems
  create_automation_rule: ['e'],
  update_automation_rule: ['e'],
  enable_automation_rule: ['e'],
  run_due_automations: ['e'],
  retry_automation_run: ['e'],
  create_recurring_schedule: ['e'],
  // D234 W3 (US-A12.16, the fold's choice 6): a copy mints an invoice generator, as create does.
  duplicate_recurring_schedule: ['e'],
  update_recurring_schedule: ['e'],
  run_due_recurring: ['e'],
  retainer_run_due: ['e'],
  set_qr_auto_apply: ['e'],
  // the E04/E05/E06 zero-egress inversion (not one of the six legs)
  mail_connect: ['zero-egress'],
  mail_reindex: ['zero-egress'],
  mail_draft_write: ['zero-egress'],
  voice_build: ['zero-egress'],
  runtime_select: ['zero-egress'],
  draft_generate: ['zero-egress'],
  draft_regenerate: ['zero-egress'],
  // (f) alters a payment destination (D65)
  set_creditor_profile: ['f'],
  set_invoice_account: ['f'],
  update_bank_account: ['f'],
  set_creditor_bank_profile: ['f'],
  contacts_set_head_office: ['f'],
  payroll_payout_profile_set: ['f'],
  confirm_creditor_iban: ['f'],
  contacts_decide_credit_limit: ['e'],
  // (b) period-end statutory valuations and postings
  post_fx_revaluation: ['b'],
  accrual_create: ['b'],
  accrual_post: ['b'],
  accrual_reverse: ['b'],
  accrual_discard: ['b'],
  accrual_update: ['b'],
  provision_create: ['b'],
  provision_post: ['b'],
  provision_release: ['b'],
  provision_reverse: ['b'],
  provision_release_reverse: ['b'],
  provision_discard: ['b'],
  provision_update: ['b'],
  fx_revaluation_reverse: ['b'],
  vat_settlement_post: ['b'],
  vat_settlement_reverse: ['b'],
  wage_journal_post: ['b'],
  wage_journal_reverse: ['b'],
  payroll_settlement_post: ['b'],
  payroll_accrual_post: ['b'],
  payroll_wagetype_set: ['b'],
  payroll_wagetype_retire: ['b'],
  payroll_statutory_set: ['b'],
  payroll_person_pay_set: ['b'],
  payroll_insurer_set: ['b'],
  payroll_year_open: ['b'],
  payroll_run_create: ['b'],
  payroll_run_calculate: ['b'],
  payroll_run_review: ['b'],
  payroll_run_release: ['b'],
  payroll_run_correct: ['b'],
  payroll_run_post: ['b'],
  payroll_run_reverse: ['b'],
  payroll_run_pay: ['b'],
  payroll_run_discard: ['b'],
  payroll_ytd_import: ['b'],
  payroll_year_choices_set: ['b'],
  // (e) A26/A35's own oversight surface; the prose delete also erases for good (a)
  set_agent_dial: ['e'],
  approve_drafted_action: ['e'],
  // N01: the batches, the batch approval and the dispatcher re-drive governed acts (e).
  approve_drafted_actions: ['e'],
  book_bank_lines: ['e'],
  post_entries: ['e'],
  call_tool: ['e'],
  reject_drafted_action: ['e'],
  reject_drafted_actions: ['e'],
  undo_bookings: ['e'],
  agent_ask: ['e'],
  agent_prose_delete: ['a', 'e'],
  // (b)+(c) G09/G11/G18/G21 migration
  migration_commit_step: ['b'],
  migration_record_approval: ['c'],
  migration_rollback_step: ['b', 'c'],
  migration_abandon_plan: ['b', 'c'],
  migration_close_plan: ['b', 'c'],
  migration_declare_control_total: ['c'],
  migration_waive_control: ['c'],
  import_open_items: ['b'],
  // G13: the import is the commit's side door (b)+(c); the purge destroys records (a)
  gl_archive_import: ['b', 'c'],
  gl_archive_purge: ['a'],
  // G12/G03: the least reversible act, and the workspace hard deletes (a); the demo mint is (d)
  go_productive: ['a'],
  discard_testmandant: ['a'],
  discard_orphan_testmandant: ['a'],
  create_demo_workspace: ['d'],
  discard_demo_workspace: ['a'],
  project_delete: ['a'],
  // D239 pj-perm-reopen: the reopen of a closed project, the time_reopen shape (a person's act with a reason).
  project_reopen: ['b'],
  po_delete: ['a'],
  // (b) inventory and purchasing judgments
  stock_run_valuation: ['b'],
  stock_stocktake_commit: ['b'],
  inventory_valuation_post: ['b'],
  inventory_valuation_reverse: ['b'],
  inventory_writedown_set: ['b'],
  inventory_writedown_release: ['b'],
  inventory_writedown_takeover: ['b'],
  inventory_valuation_opening: ['b'],
  inventory_stocktake_commit: ['b'],
  match_bill: ['b', 'c'],
  goods_receipt_reverse: ['b'],
  landed_cost_allocate_confirm: ['b'],
  landed_cost_reverse: ['b'],
  expense_claim_reverse: ['b'],
  dunning_fee_reverse: ['b'],
  // (a) D254 item 5: the posted mark of a reminder letter, append-only
  mark_dunning_letter_posted: ['a'],
  asset_transaction_reverse: ['b'],
  // (f)+(e) M02's two publish dials, as their block names them
  sync_publish_enable: ['f', 'e'],
  sync_publish_disable: ['f', 'e'],
  // (b)+(a) G20, as its block names them
  implementation_signoff_record: ['b', 'a'],
  implementation_project_close: ['b', 'a'],
  // (e) N00 the landscape; reset, delete and copy replace or remove a data root (a)
  env_create: ['e'],
  env_switch: ['e'],
  env_rename: ['e'],
  env_reset: ['e', 'a'],
  env_delete: ['e', 'a'],
  env_copy: ['e', 'a'],
  // (c) A39 the bank inbox; (e) the decision model nobody asked
  book_bank_line: ['c'],
  reopen_bank_line: ['c'],
  ignore_bank_line: ['c'],
  suggest_bank_lines: ['e'],
  set_bank_standard: ['c'],
  clear_bank_standard: ['c'],
  mine_rules: ['e'],
  // (c)+(e) a stored rule never decides a bank fact or moves a bank ledger
  create_entry_for_txn: ['c', 'e'],
  confirm_match: ['c', 'e'],
  record_incoming_credit: ['c', 'e'],
  import_camt: ['c', 'e'],
  import_camt_files: ['c', 'e'],
  import_bank_statement: ['c', 'e'],
  set_bank_csv_mapping: ['c'],
  import_settlement: ['c', 'e'],
  set_settlement_template: ['c'],
  set_settlement_table_mapping: ['c'],
  pull_settlement: ['c', 'e'],
  book_settlement_payout: ['c', 'e'],
  set_settlement_source: ['c', 'e'],
  resolve_settlement_event: ['c', 'e'],
  set_settlement_event_ignored: ['c', 'e'],
  state_settlement_reading: ['c', 'e'],
  answer_settlement_rows: ['c', 'e'],
  answer_settlement_sale: ['c', 'e'],
  state_settlement_numbers: ['c', 'e'],
  state_settlement_pair: ['c', 'e'],
  book_settlement_sales: ['c', 'e'],
  resolve_possible_duplicate: ['c'],
  set_write_off_threshold: ['c', 'e'],
  record_payment: ['c', 'e'],
  allocate_payment: ['c', 'e'],
  release_payment_allocation: ['c', 'e'],
  reverse_payment: ['c', 'e'],
  set_bank_opening_balance: ['c', 'e'],
  // (e) D172: a rule never rewrites the settings it runs under
  settings_set: ['e'],
  settings_reset: ['e'],
  turnover_start_set: ['e'],
  forms_set: ['e'],
  forms_reset: ['e'],
  config_apply: ['e'],
  config_revert: ['e'],
  // (d) D178 point 7: a person-scope preference reaches beyond the rule's tenant
  prefs_set: ['d'],
  prefs_reset: ['d'],
  // (c), (d) M01 (D278.7): an instance key reaches every company and names who administers the instance
  instance_settings_set: ['c', 'd'],
  instance_settings_reset: ['c', 'd'],
  instance_role_define: ['c', 'd'],
  instance_role_retire: ['c', 'd'],
  instance_role_assign: ['c', 'd'],
  instance_role_unassign: ['c', 'd'],
  // (c) N02 (D183): a drop link invites a person to act on a booking; only a person or an agent asking now mints one
  files_drop_link: ['c'],
  // (e) N00: a rule never rewrites the house notes agents run under
  hausbuch_note_set: ['e'],
  hausbuch_note_archive: ['e'],
  // (e) N04: the autopilot's grant, its stop, the Dauerbuchung schedules and the digest's "Gesehen"
  grant_rule_autobook: ['e'],
  set_rule_autobook_ceiling: ['e'],
  revoke_rule_autobook: ['e'],
  set_vorlage_schedule: ['e'],
  clear_vorlage_schedule: ['e'],
  autopilot_mark_seen: ['e'],
  switch_on_restored_autobook: ['e'],
  apply_restored_agent_powers: ['e'],
  leave_restored_agent_powers_off: ['e'],
  reopen_restored_agent_powers: ['e'],
  // (d) O00 the install's notes marker
  whats_new_mark_seen: ['d'],
  repair_install_start: ['d'],
  repair_install_cancel: ['d'],
  // (e) A41.3: the receipt assignment and the figure confirmation that unattended booking rests on
  assign_beleg: ['e'],
  release_beleg: ['e'],
  assign_beleg_file: ['e'],
  confirm_capture_figures: ['e'],
  // (a, c) P00 (D229): a person's credentials, an outward write to a public shop, the credential's deletion
  shop_connect_shopify: ['c'],
  shop_push: ['a'],
  shop_disconnect: ['a'],
  // D243 R01 (c, e): a cash entry and the import record money a person handled, the record_payment legs; the
  // Gründe are the cash book's configuration, the hausbuch legs.
  book_cash_entry: ['c', 'e'],
  import_cash_book: ['c', 'e'],
  set_cash_reason: ['e'],
  archive_cash_reason: ['e'],
  // D243 R03 / R05 (b): the day's takings and a voucher sale are a person's register recap
  post_cash_takings: ['b'],
  sell_voucher: ['b'],
  // J02 US-J02.10
  container_return: ['b'],
  container_keep: ['b'],
  // D243 R06: a stored rule never asserts that cash moved between Kassen
  transfer_cash: ['c'],
  // D243 R02 (b): the count and the close are the cash book's regular check (MWST-Info 16 Ziff. 1.6.3), a duty
  // a person owns; the confirmation is the second person's word
  record_cash_count: ['b'],
  confirm_cash_count: ['b'],
  reverse_cash_count: ['b'],
  close_cash_day: ['b'],
  reopen_cash_day: ['b'],
  // D243 R04 (b, zero-egress): a sale, a refund and a void are the till's record a person makes at the counter; the
  // receipt mail is an outward send
  pos_sale_post: ['b'],
  pos_refund_post: ['b'],
  pos_sale_void: ['b'],
  pos_receipt_email: ['zero-egress'],
  // (e) D236 Einkauf (REQ): the Einkauf scheduler step
  procurement_run_due: ['e'],
  // (b) D236 Einkauf, match slice: the override and the reverse of a three-way match
  match_three_way_override: ['b'],
  match_three_way_reverse: ['b'],
  // (b) D236 Einkauf (A55 supplier returns): the reversal of a sent return
  supplier_return_reverse: ['b'],
  supplier_return_agree: ['b'],
  // (d) no `workspaceId` to pin, or a row every company is offered
  group_set: ['d'],
  group_member_set: ['d'],
  group_setting_set: ['d'],
  group_grant_set: ['d'],
  group_chart_set: ['d'],
  group_account_set: ['d'],
  account_mapping_set: ['d'],
  group_rate_set: ['d'],
  ic_partner_set: ['d'],
  ic_document_send: ['d'],
  ic_document_take: ['d'],
  ic_document_reject: ['d'],
  portal_resolve: ['d'],
  migration_save_map_template: ['d'],
  set_diagnostics: ['d'],
  clear_diagnostics: ['d'],
  prepare_feedback: ['d'],
};

/** The denylisted verbs tagged with `leg`, in `NOT_AUTOMATABLE_LEGS` order. */
export function denylistVerbsOnLeg(leg: DenylistLeg): string[] {
  return Object.entries(NOT_AUTOMATABLE_LEGS)
    .filter(([, legs]) => legs.includes(leg))
    .map(([verb]) => verb);
}

/** Is `tool` a verb a rule may never name as its action? */
export function isNotAutomatable(tool: unknown): boolean {
  return typeof tool === 'string' && NOT_AUTOMATABLE.has(tool);
}

// G22 leg 2 (D129, spec §10.8): the denylist keyed on the INPUT. `checklist_start` stays automatable
// (the seeded daily rules start the MWST-Periode and the Monatsabschluss), but a rule naming the
// `year_close` template is refused at definition time with `template_not_automatable`: the year close
// is started deliberately. The same shape as `NOT_AUTOMATABLE`, one level down; kept import-free like
// the set above, and mirrored by `NOT_AUTOMATABLE_TEMPLATE_IDS` in `src/core/checklists/autostart.ts`
// (a test asserts the two agree).
// D234 W2 (review finding 1): the value `*` denies the field whatever it holds. `pause_recurring_schedule` stays a
// stop button a rule may press, but a pause with `resumeOn` schedules a RESUME, which bills the missed periods, so a
// rule may not carry it.
export const NOT_AUTOMATABLE_INPUTS: Readonly<Record<string, Readonly<Record<string, ReadonlySet<string>>>>> = {
  checklist_start: { templateId: new Set(['year_close']) },
  pause_recurring_schedule: { resumeOn: new Set(['*']) },
  // D236 Einkauf (slice RCV, ek-gr-cost-override): a receipt line valued at a cost other than the order's is a
  // money judgment a person makes; a stored rule may fill a draft receipt, never with the cost override.
  goods_receipt_upsert_lines: { costOverride: new Set(['*']) },
  // G09 critic round 4 (R11): releasing a migration tie-out hold is a person's audited act (D172). A rule fires
  // as its author, so a person-authored rule would release the hold with no person present; it may still
  // reverse an entry, never with the override.
  reverse_entry: { overrideReason: new Set(['*']) },
  // D01 §13: promising more than is free against the company's rule (`stock.oversell` = refuse) is a person's act. A rule
  // may still confirm or correct an order, never with the exception.
  sales_order_confirm: { allowMoreThanFree: new Set(['*']) },
  sales_order_update: { allowMoreThanFree: new Set(['*']) },
  // US-J01.22: sending goods that are named for another order is a person's act too.
  delivery_note_issue: { allowReservedLot: new Set(['*']) },
  // G22 §12 (D359): the bank's year-end balances are typed and confirmed by a person who compared them.
  checklist_item_complete: { itemId: new Set(['bank_balance_typed']) },
  // Setting the bank point aside closes the step without a comparison, so that is a person's act too.
  checklist_item_skip: { itemId: new Set(['bank_balance_matches', 'bank_balance_typed']) },
};

/** The input field and value a rule may never fire `tool` with, or undefined when the input is admissible. */
export function notAutomatableInput(tool: unknown, input: unknown): { field: string; value: string } | undefined {
  if (typeof tool !== 'string' || input === null || typeof input !== 'object') return undefined;
  const fields = NOT_AUTOMATABLE_INPUTS[tool];
  if (fields === undefined) return undefined;
  for (const [field, denied] of Object.entries(fields)) {
    const value = (input as Record<string, unknown>)[field];
    if (denied.has('*') && value !== undefined && value !== null) return { field, value: String(value) };
    if (typeof value === 'string' && denied.has(value)) return { field, value };
  }
  return undefined;
}
