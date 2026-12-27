/**
 * EVERY setting of a company is one of two things to a restore (G04 item 18, `../data/restoredPowers.ts`): it can widen what the agent does
 * or sees without a person (`AGENT_POWER_LANDING`, with the stored values that are no wider than what a new company starts with),
 * or it cannot (`GIVES_AGENT_NOTHING`, with the reason). A restore switches the wider ones off: a person gave them in the company
 * the backup was taken of, and says it again here, with one press. A key in neither comes back on its default and is named:
 * nobody has said yet that it is harmless. `test/settings/agent-power-classes.test.mjs` holds the keys each reason covers, one by
 * one, so a new setting is red until somebody has read who reads it.
 *
 * What a person made stricter than the default stays (always a person for money, a shorter token): dropping it would hand the
 * agent more than the backup did.
 */
import { settingDef, valueFitsSchema, type SettingValue } from './registry.js';

/** The value that may land beside the default; the default itself where nothing of it may. */
type Landing = (value: SettingValue, byDefault: SettingValue) => SettingValue;

/** The entries of a list setting; `none` is the word for the empty list, never an entry (critic F6, F7). */
const parts = (v: SettingValue): string[] => String(v).split(',').map((p) => p.trim()).filter((p) => p.length > 0 && p !== 'none');

/** The values from the strictest to the most open: none more open than the default lands. */
const upToDefault = (...order: readonly string[]): Landing => (value, byDefault) => (order.indexOf(String(value)) <= order.indexOf(String(byDefault)) ? value : byDefault);
/** The default is the open end, so any stored value is that or stricter. */
const openByDefault: Landing = (value) => value;
const atMostDefault: Landing = (value, byDefault) => (Number(value) <= Number(byDefault) ? value : byDefault);
const atLeastDefault: Landing = (value, byDefault) => (Number(value) >= Number(byDefault) ? value : byDefault);
/** A list of what the agent may: nothing beyond the default list lands. */
const onlyFromDefault: Landing = (value, byDefault) => {
  const known = parts(byDefault);
  const kept = parts(value).filter((p) => known.includes(p));
  return kept.length === parts(value).length ? value : kept.join(',');
};
/** A list of what always waits for a person: what the default keeps back stays kept back. */
const atLeastDefaultList: Landing = (value, byDefault) => {
  const missing = parts(byDefault).filter((p) => !parts(value).includes(p));
  if (missing.length === 0) return value;
  // Nothing of its own: the default itself, in its own words.
  return parts(value).every((p) => parts(byDefault).includes(p)) ? byDefault : [...parts(value), ...missing].join(',');
};

/** A list a person keeps, or a limit where only the default itself is no wider. */
const onlyDefault: Landing = (_value, byDefault) => byDefault;

/** Every key that can widen the agent: all that are marked `widensAgent` (`./presentation.ts`), and those that widen it by what they leave out. */
export const AGENT_POWER_LANDING: Readonly<Record<string, Landing>> = {
  'access.api_tokens': openByDefault,
  'access.api_token_default_days': atMostDefault,
  'access.api_token_max_days': atMostDefault,
  'access.agent_restore': upToDefault('off', 'on'),
  // To be asked gives the agent nothing: only keeping them unasked is wider than the default.
  'access.restore_agent_powers': (value, byDefault) => (value === 'as_backup' ? byDefault : value),
  'agent.decide_proposals': upToDefault('off', 'reject', 'decide'),
  'agent.decide_proposals_families': onlyFromDefault,
  'agent.grant_imports_agent_files': openByDefault,
  'agent.review_settlement_feed': openByDefault,
  'agent.money_release': openByDefault,
  'agent.approve_on_owner_word': upToDefault('off', 'on'),
  'agent.may_set_person_prefs': openByDefault,
  // Who answers for one issue which revenue account a draft line books on: a person, until one said an agent may.
  'invoices.draft_account_agent_answer': upToDefault('person_only', 'agent_audited'),
  'agent.owner_word_excluded': atLeastDefaultList,
  'agent.owner_word_before_draft_minutes': atMostDefault,
  'agent.ignore_under_grant': openByDefault,
  'agent.settings_sections': onlyFromDefault,
  'agent.settings_area_respects_strong_default': (value, byDefault) => (value === true ? value : byDefault),
  'agent.settings_proposals_open_max': atMostDefault,
  'rules.autobook': openByDefault,
  'rules.autobook_offer_after': atLeastDefault,
  'rules.autobook_amount_headroom': atMostDefault,
  'rules.autobook_typed_ceiling': openByDefault,
  'rules.autobook_scope': upToDefault('new_lines', 'open_lines'),
  'rules.autobook_derived_keys': openByDefault,
  // A rule the agent books by stops when a person corrects it; one that goes on does more.
  'rules.autobook_suspend_on_change': upToDefault('on', 'off'),
  'cash.agent_counts': upToDefault('human_only', 'granted'),
  'cash.agent_drafts_takings': upToDefault('off', 'on'),
  // With `bills.recurring_auto` on, a due bill is booked with nobody at the screen; as a draft it waits.
  'bills.recurring_mode': upToDefault('draft', 'post'),
  'files.duplicate_beleg': upToDefault('refuse', 'confirm', 'allow'),
  'belege.autobook_figure_trust': upToDefault('confirmed', 'agent'),
  'belege.qr_trust_folder': openByDefault,
  'settlement.agent_sees_email': upToDefault('masked', 'shown'),
  'setup.agent_may_answer': upToDefault('proposal', 'direct'),
  // On, a rule the agent rewrites runs on, as the person who had written it.
  'automation.edit_keeps_author': (value, byDefault) => (value === false ? value : byDefault),
  // Off, copying the company and acting on an owner are no longer an owner's alone.
  'access.self_binding': upToDefault('on', 'off'),
  // Wider, the agent's own records show it salaries it has no right to.
  'access.agent_record_scope': upToDefault('by_right', 'book_readers'),
  'files.personnel_relink': upToDefault('refuse', 'holder_only'),
  // On, the agent makes a copy of the company by itself; the two after it say how much of the real data such a copy keeps.
  'environments.masked_copies': upToDefault('off', 'on'),
  'copies.mask_scope': upToDefault('all_text', 'name_patterns'),
  'copies.stored_files': upToDefault('drop', 'keep_pseudonymize', 'keep'),
  // What the agent hands in counts as approved, without anybody having approved it.
  'time.approval': upToDefault('required', 'off'),
  'requisitions.approval_threshold_rappen': onlyDefault,
  'requisitions.unpriced_approval': upToDefault('always', 'by_limit'),
  // The dial reads it: with `warn` an agent's call-off over the agreed quantity asks nobody.
  'sales_orders.call_off_over': upToDefault('refuse', 'warn'),
  // Confirming an order asks no dial: with `new_only` an agent confirms an older draft for a customer who has been blocked since.
  'contacts.block_reach': upToDefault('new_and_drafts', 'new_only'),
  // With `warn` an agent's draft bills hours beyond the agreed ceiling, which `cut` leaves out.
  'billing.project_ceiling': upToDefault('hold', 'cut', 'warn'),
  // Under `ask` an agent's call to book a supplier's refund on an asset is a person's; with `spread` or `at_once` it books it too.
  'assets.refund_depreciation': (value, byDefault) => (value === 'ask' ? value : byDefault),
  'approvals.threshold_rule': upToDefault('from', 'above'),
};

/**
 * The settings that give the agent nothing: a key, or a whole section where the reason holds for each key of it (`section.`). The longest name
 * wins. A key of `AGENT_POWER_LANDING` is judged there, whatever its section says here.
 */
export const GIVES_AGENT_NOTHING: readonly { readonly why: string; readonly keys: readonly string[] }[] = [
  {
    why: 'How the books reckon, date, number, check or word something. Booking, issuing, paying and sending by it ask a person until they say otherwise: the dial is empty after a restore.',
    keys: [
      'assets.', 'audit.', 'bills.', 'billing.', 'cash.', 'checklists.', 'closing.', 'contacts.', 'containers.', 'costing.', 'creditor_payments.', 'deals.', 'delivery_notes.', 'documents.', 'dunning.',
      'files.', 'goods_receipts.', 'group.', 'hr.', 'inventory.', 'invoices.', 'items.', 'landed_costs.', 'ledger.', 'liquidity.', 'masterdata.', 'migration.', 'payments.', 'payroll.', 'periods.',
      'pos.', 'procurement_analytics.', 'projects.', 'purchasing.', 'recurring.', 'requisitions.fractional_qty', 'sales_orders.', 'settlement.', 'spesen.', 'statutory.', 'stock.', 'supplier_performance.', 'supplier_returns.',
      'time.', 'valuation.', 'vat.', 'vouchers.',
      'company.invoice_name_follows', 'company.uid_check', 'customization.field_label_en', 'customization.field_place', 'customization.required_missing', 'fx.',
    ],
  },
  { why: 'What a page, a list or an answer shows, or whether a page asks a person before their press. Never what the agent may do.', keys: ['access.menu_by_role', 'access.profile_hint', 'agent.undo_hints', 'areas.', 'attention.', 'automation.failure_notice', 'automation.new_rule_time', 'bank.own_iban_notice', 'dashboard.', 'hausbuch.', 'journal.', 'open_items.', 'overview.', 'payables.company.page_layout', 'releases.', 'reports.', 'review.', 'status.'] },
  { why: 'When TILL copies the company beside its book on this computer, how many copies stay and when it warns. Bringing one back is judged by `access.agent_restore`.', keys: ['backup.'] },
  { why: 'What the audit trail keeps of a reading. It opens nothing to read.', keys: ['access.overview_trail'] },
  { why: 'An answer about the company itself.', keys: ['setup.'] },
  { why: 'Whether TILL fetches the public rates of the customs office. The daily fetch runs as the owner, an agent that asks for one asks the dial, and a day that has a rate keeps it.', keys: ['fx.rates_load'] },
  { why: 'Who proposes, pairs or offers what. A proposal books nothing and waits for a person; the press that books many lines is a person\'s.', keys: ['bank.', 'belege.', 'rules.'] },
  { why: 'It drafts by itself and issues, books and sends nothing.', keys: ['assets.auto_run', 'purchasing.backorder_requisition', 'purchasing.buy_on_order', 'purchasing.reorder_auto', 'retainers.'] },
  { why: 'Only a Serie set to issue by itself does, and that is judged Serie by Serie.', keys: ['recurring.auto_generate'] },
  { why: 'It makes what is due as `bills.recurring_mode` says, and that is judged: a draft after a restore.', keys: ['bills.recurring_auto'] },
  { why: 'A source comes back without its token, so nothing is pulled before a person saves it again.', keys: ['settlement.pull_mode'] },
  { why: 'It rules what a rule does, and only a rule a person wrote runs.', keys: ['automation.cancel_posted', 'automation.same_rule'] },
  { why: 'It shows the books as a role sees them: it only narrows what the caller may read, and refuses every write.', keys: ['access.preview_as_role'] },
  { why: 'The default is the open end: every other value holds back more.', keys: ['access.action_rights', 'access.agent_setup', 'access.anchor_requires_human', 'access.control_settings_owner', 'access.grant_ceiling', 'access.sod_mode', 'agent.reject_reason', 'agent.require_preview_digest', 'approvals.cancel_bookings', 'automation.empty_placeholder', 'automation.personnel_flow', 'automation.scheduler', 'automations.scheduler_role', 'payroll.wage_file_gate', 'requisitions.approvers', 'requisitions.self_approve'] },
  { why: 'The pairs do nothing before `access.sod_mode` is on, and the default is off.', keys: ['access.sod_rules'] },
  { why: 'How a call is written, repeated or listed. Each act in it asks the same dial.', keys: ['agent.batch_max_items', 'agent.http_tools', 'agent.require_idempotency_key', 'idempotency.', 'mcp.'] },
  { why: 'The agent always proposes a new IBAN; these are about a person who types one.', keys: ['vendors.'] },
  { why: 'Nothing without `environments.masked_copies`, and neither value shows a real number.', keys: ['copies.ahv_numbers', 'copies.pseudonym_key'] },
  { why: 'Which folder or mailbox is read, never what is booked from it.', keys: ['files.belegeingang_scan', 'mail.'] },
  { why: 'When one command counts as stalled, and whether TILL then starts anew. It ends a computation that wrote nothing.', keys: ['server.'] },
  { why: 'A shop comes back disconnected, and connecting and pushing are a person\'s.', keys: ['shop.'] },
];

/** What a restore makes of `key`: `computer` is decided by item 14, `unjudged` lands on its default. */
export function agentPowerClass(key: string): { readonly is: 'widens' | 'computer' | 'unjudged' } | { readonly is: 'nothing'; readonly why: string; readonly by: string } {
  if (settingDef(key)?.portable === 'computer') return { is: 'computer' };
  if (AGENT_POWER_LANDING[key] !== undefined) return { is: 'widens' };
  const named = GIVES_AGENT_NOTHING.flatMap(({ why, keys }) => keys.filter((k) => (k.endsWith('.') ? key.startsWith(k) : key === k)).map((by) => ({ why, by })));
  const nearest = named.sort((a, b) => b.by.length - a.by.length)[0];
  return nearest === undefined ? { is: 'unjudged' } : { is: 'nothing', ...nearest };
}

/** Is the default of `key` its open end, so that only going back to it gives the agent more? */
export const opensByDefault = (key: string): boolean => AGENT_POWER_LANDING[key] === openByDefault;

/** A setting that starts at its open end and has steps on the way there, the strictest first. */
const STEPS_TO_OPEN: Readonly<Record<string, readonly SettingValue[]>> = { 'rules.autobook_derived_keys': ['off', 'bank_fees', 'all'] };

/** Is `value` wider than `now`: would it not land beside it? A setting where only the default is no wider has no such order. */
export const widerThanNow = (key: string, value: SettingValue, now: SettingValue): boolean => {
  const lands = AGENT_POWER_LANDING[key];
  return lands !== undefined && !(lands === onlyDefault && value === settingDef(key)?.default) && lands(value, now) !== value;
};

/** Does `value` give the agent more: more than a new company would or than it has `now`, or where a new company gives it all, all there is or a step beyond `now`? */
export function givesAgentMore(key: string, value: SettingValue, now: SettingValue): boolean {
  if (!opensByDefault(key)) return landAgentPower(key, JSON.stringify(value)).off || widerThanNow(key, value, now);
  const steps = STEPS_TO_OPEN[key] ?? [];
  return value === settingDef(key)?.default || steps.indexOf(value) > steps.indexOf(now);
}

/** The values of `key` that would give the agent more than `now`, where the setting has a list of them: each that would not land beside it. */
export function widerValues(key: string, now: SettingValue): SettingValue[] | undefined {
  const schema = settingDef(key)?.schema;
  const values: readonly SettingValue[] | undefined = schema?.type === 'enum' ? schema.values : schema?.type === 'boolean' ? [true, false] : undefined;
  // Where the default is the open end, going back to it is wider, and so is a step towards it.
  return values?.filter((v) => v !== now && (widerThanNow(key, v, now) || (opensByDefault(key) && givesAgentMore(key, v, now))));
}

/**
 * What a stored value of `key` becomes when the agent's rights come back switched off: `value` to keep (undefined: none, the
 * default holds), and `off`, whether that takes something from the agent. A value that no longer fits its setting has no
 * effect and is left alone, and so is a key that gives the agent nothing (`agentPowerClass`).
 */
export function landAgentPower(key: string, valueJson: string): { off: false } | { off: true; was: SettingValue; value: SettingValue | undefined } {
  const def = settingDef(key);
  if (def === undefined || !['widens', 'unjudged'].includes(agentPowerClass(key).is)) return { off: false };
  let was: unknown;
  try {
    was = JSON.parse(valueJson);
  } catch {
    return { off: false };
  }
  if (!valueFitsSchema(def.schema, was)) return { off: false };
  const lands = (AGENT_POWER_LANDING[key] ?? onlyDefault)(was, def.default);
  if (lands === was) return { off: false };
  return { off: true, was, value: lands === def.default ? undefined : lands };
}

/**
 * A list of what always waits for a person reads the wrong way round among rights: a shorter list is the wider right. So such a
 * setting is told by what the agent may then do: the entries of the default that `was` had let go.
 */
const KEPT_BACK: Readonly<Record<string, { en: string; 'de-CH': string }>> = {
  'agent.owner_word_excluded': { en: 'Approves on your word', 'de-CH': 'Genehmigt auf dein Wort' },
};

export function letGo(key: string, was: SettingValue): { name: { en: string; 'de-CH': string }; allows: string[] } | undefined {
  const name = KEPT_BACK[key];
  const def = settingDef(key);
  return name === undefined || def === undefined ? undefined : { name, allows: parts(def.default).filter((p) => !parts(was).includes(p)) };
}
