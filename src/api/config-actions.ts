/**
 * G23 (D230), form layouts and the configuration package: eleven verbs (three writes, eight reads), and G24 K1's
 * ledger, revert and resolver (one write, two reads), defined here
 * and spread into `ACTIONS` as ONE line (the `settingsActions` precedent), so several agents appending to the
 * append-only registry at once collide over a line rather than a block.
 *
 * `config_apply` is PERSON ONLY (`write:reversible:human-only`): an agent sets a package up through the per-item
 * `calls` `config_diff` lists, each governed as by hand. `forms_set` / `forms_reset` draft under `customize`.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionKind } from './actionKind.js';
import { formsGet, formsHistory, formsList, formsReset, formsSet, screenFormsSet } from '../core/customization/forms/layouts.js';
import { configApply, configDiff, configExport } from '../core/customization/package/package.js';
import { configStandards } from '../core/customization/package/standards.js';
import { configManifest, configUpgradeCheck } from '../core/customization/package/manifest.js';
// G24 K1 (US-G24.1 to .4): the configuration ledger, the way back and the one resolver.
import { configHistory } from '../core/customization/package/ledger.js';
import { configRevert, screenConfigRevert } from '../core/customization/package/revert.js';
import { configResolve } from '../core/customization/process/resolve.js';

export interface ConfigActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  STR: { readonly type: 'string' };
}

const OBJ = { type: 'object' } as const;
const LAYOUT_WORDS =
  'layout { order: group keys, hidden: group keys, required: field keys, prefill: { field: value } }, each part optional (absent = the standard form: code order, nothing hidden, nothing required beyond the form, no prefill)';

export function configActions(h: ConfigActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR } = h;
  return [
    ctxAction(
      'forms_list',
      'read',
      'List the record kinds that have a form layout (G23, Formulare), each with its de-CH and en label and whether this workspace customized it.',
      ctxSchema(),
      (ctx) => formsList(ctx),
    ),
    ctxAction(
      'forms_get',
      'read',
      'Read the form of one record kind as THIS caller sees it: the groups in order, each with locked (it holds a field the form always asks for), hidden and hiddenBy (workspace | person), personMayHide, and its fields with required, requiredBy (form | workspace), the prefill values allowed and the prefill set; plus the workspace layout and the person\'s own hidden groups. A form-required field is required by the form: fill records the way this form does. Stale members a later build no longer admits are named in stale. unknown_form for a kind without a form.',
      ctxSchema({ entityKind: STR }, ['entityKind']),
      (ctx, input) => formsGet(ctx, input),
    ),
    withPrevalidate(
      ctxAction(
        'forms_set',
        'write:reversible:internal',
        `Set the workspace layout of one form (Formulare), replacing the stored one: ${LAYOUT_WORDS}. Refused: unknown_form_member, form_group_locked (a group holding an always-required field), required_field_hidden (a required field inside a hidden group), invalid_form_layout (a field that cannot be required or prefilled, a value outside its list, a key named twice). A layout equal to the standard is stored as none. Every change keeps who, when, from what to what (forms_history) and an audit row. reason optional. Needs manage_settings. The way back is forms_set to the previous layout or forms_reset.`,
        ctxSchema({ entityKind: STR, layout: OBJ, reason: STR, idempotencyKey: STR }, ['entityKind', 'layout', 'idempotencyKey']),
        (ctx, input) => formsSet(ctx, input),
      ),
      (_ctx, input) => screenFormsSet(input) ?? undefined,
    ),
    ctxAction(
      'forms_reset',
      'write:reversible:internal',
      'Return one form to the standard layout by removing this workspace\'s layout (recorded in forms_history and the audit trail). A form without a layout is left as it is. reason optional. Needs manage_settings. The way back is forms_set to the previous layout.',
      ctxSchema({ entityKind: STR, reason: STR, idempotencyKey: STR }, ['entityKind', 'idempotencyKey']),
      (ctx, input) => formsReset(ctx, input),
    ),
    ctxAction(
      'forms_history',
      'read',
      'Read who changed which form layout, from what to what, when and how (seat, via direct | vorschlag | dial | package), newest first, optionally for one entityKind. limit 1 to 200 (default 50); pass nextBefore as before for the next page.',
      ctxSchema({ entityKind: STR, limit: { type: 'integer' }, before: STR }),
      (ctx, input) => formsHistory(ctx, input),
    ),
    ctxAction(
      'config_export',
      'read',
      'Export this workspace\'s setup as one configuration package (G23, format till.config): every stored portable setting (a value equal to the default is a pin), the form layouts and the live custom field definitions, the saved views and the automation rules, plus the installed plugins as information. Only what the caller may read goes along: a view of a kind they may read, a rule only with read_automations and the right of its action. ownViews true adds the caller\'s own personal views, which become the own views of whoever applies the package (left out by default). A view or rule that names a record of this book (an account, a contact) or a secret stays here. Never a record value or a secret; settings that describe this computer or act on this book (the Belegnummer keys) stay out. Canonical JSON (sorted keys), so the same setup gives the same package and packageSha256. skipped names every stored value left out: one that no longer fits its setting, one still stored under a retired setting name (why retired), a view or rule that names_a_record or names_a_secret, an own view by the name of a shared one on the same table (name_taken), a rule this build would refuse (rule) or the caller may not read (no_right_to_read). meta { id, label } is optional.',
      ctxSchema({ meta: OBJ, ownViews: { type: 'boolean' } }),
      (ctx, input) => configExport(ctx, input),
    ),
    ctxAction(
      'config_diff',
      'read',
      'Preview a configuration package against this workspace (or against base, a second package): items [{ layer settings | forms | fields | views | automations, path, change add | change | pin, from, to, words in de-CH and en, moneyPath, humanOnly, askFirst, widensAgent }], refusals (any refusal refuses the whole package: an unknown key, a value outside its schema or its list rule, a missing capability, an invalid form layout, a field G00 would refuse or one archived or a draft here), retired (keys a build retired; mapped to the successor or dropped), notApplied (settings for another computer or another book, plugins not installed), removed (only with base), same, kept (what the workspace holds and the package does not name stays), calls (the per-item settings_set, forms_set, define_field, create_ or update_saved_view and create_, update_ or disable_automation_rule calls an AGENT makes to set the package up, each with its route in words: the agent never calls config_apply), and previewSha256 for config_apply. Pure, writes nothing.',
      ctxSchema({ package: OBJ, base: OBJ }, ['package']),
      (ctx, input) => configDiff(ctx, input),
    ),
    ctxAction(
      'config_apply',
      'write:reversible:human-only',
      'Apply a whole configuration package, PERSON ONLY (Einstellungen > Konfiguration): an agent seat or a plugin call is refused human_only (reason person_only) and sets the package up through the calls config_diff lists. expectPreviewSha256 is config_diff\'s previewSha256; the preview is computed again in this call and a different digest is preview_stale (with the fresh digest), any refusal package_refused (with the list). All or nothing in one transaction; overlay (what the package does not name stays); idempotent (a second apply changes nothing; the same key with the same package answers the stored result, with another package idempotency_key_conflict, fields package, applying nothing). Every automation rule ends up switched off and belongs to the person who applies: a new one arrives off, a changed one of the same name is switched off, one that does the same already is left as it is. Each setting, form, field, view and rule is written through its own layer; each setting and form change keeps a history row naming the package (a field definition keeps none, as by hand); one audit row and one apply-log row per package, and every change in ONE configuration ledger change set (changeSet in the answer). Needs manage_settings and each item\'s own capability. The way back is config_revert with that changeSet, or each item\'s own verb with the from the preview listed.',
      ctxSchema({ package: OBJ, expectPreviewSha256: STR, reason: STR, idempotencyKey: STR }, ['package', 'expectPreviewSha256', 'idempotencyKey']),
      (ctx, input) => configApply(ctx, input),
    ),
    ctxAction(
      'config_standards',
      'read',
      'List the standard configuration packages TILL ships (synthetic starting points: freelancer, gmbh_stock, treuhand_client), each a till.config package with meta { id, label }. Preview one with config_diff.',
      ctxSchema(),
      (ctx) => configStandards(ctx),
    ),
    ctxAction(
      'config_manifest',
      'read',
      'This build\'s customization seams as data: formatVersion, the settings with default, schema, moneyPath, portable and askFirst, the retired settings and their successors, the recorded money default changes, and every form with its groups (locked) and fields (alwaysRequired, requirable, prefill). Pass it from an incoming build to config_upgrade_check.',
      ctxSchema(),
      (ctx) => configManifest(ctx),
    ),
    ctxAction(
      'config_upgrade_check',
      'read',
      'Check this workspace\'s customizations against an INCOMING build\'s manifest (config_manifest of that build) before an upgrade: overridden settings it retires (and their successor), followed defaults that move (money path: stays at the current value; an open question keeps its question), stored values its schema refuses, form layouts naming a member it retires or locks, and a package format it cannot read. findings [{ kind, path, moneyPath, words }]. Pure.',
      ctxSchema({ manifest: OBJ }, ['manifest']),
      (ctx, input) => configUpgradeCheck(ctx, input),
    ),
    // --- G24 K1: one ledger and the way back -------------------------------------------------------------
    ctxAction(
      'config_resolve',
      'read',
      'Read the value in force for one configuration object and the layer it came from (G24, Konfiguration): object is settings.<key> (a bare setting key also works), forms.<kind> or fields.<kind>.<key>. Answers value, source (default: nothing stored, TILL\'s default; profile: set by applying a profile package team, gruppe or grossbetrieb; package: set by applying another package; own: this company set it), packageName, setBy, setAt, the ledger changeSet that stored it, and stale (a stored value this build ignores). unknown_config_object for anything else. Needs read_master_data, and for a field the read right of its record kind (as list_field_defs). Pure.',
      ctxSchema({ object: STR }, ['object']),
      (ctx, input) => configResolve(ctx, input),
    ),
    ctxAction(
      'config_history',
      'read',
      'Read the configuration ledger (G24, Konfiguration > Verlauf): every change to a setting, the company\'s own facts (area settings, object company.<field>: name, legalForm, uid, mwstNo, creditorName, creditorAddress, creditorIban, baseCurrency, fiscalYearStart, vatMethod, vatAccounting, vatRegistered, defaultPaymentTermsDays), a form layout, custom field, shared saved view, automation rule or document template, newest first, each with its changeSet (one per act; a package apply or a revert is one set), area, object, op, before, after, actor, seat (person, agent, plugin, system), source (direct, package with sourceRef the package digest and packageName, revert with sourceRef the change set taken back, automation with sourceRef the rule whose firing made it, actor its author), the Vorschlag a person approved, overwrote and reason. Filter by object (exact, or a prefix ending in a dot), area, actor or changeSet. A row is answered only to a reader who may read its object through the area\'s own read verb (read_master_data for settings, forms and templates, the record kind\'s read right for fields and shared views, read_automations for rules); the others in the page\'s span are only counted in hidden. An object filter naming an object the reader may not read that way (a field of a record kind it may not read, a rule without read_automations) is refused with that right, as config_resolve refuses it, and an exact object filter counts no hidden row, so no answer tells whether one object exists. limit 1 to 200 (default 50); pass nextBefore as before for the next page. Needs manage_settings.',
      ctxSchema({ object: STR, area: STR, actor: STR, changeSet: STR, limit: { type: 'integer' }, before: STR }),
      (ctx, input) => configHistory(ctx, input),
    ),
    withPrevalidate(ctxAction(
      'config_revert',
      'write:reversible:internal',
      'Take one configuration change set back (G24, Zurücknehmen): the inverse runs as a NEW change set through each area\'s own writer and rules (a setting as settings_set or settings_reset would, a form as forms_set, a field as define_field and archive_field; a created field comes back archived, never deleted). A row applies only while nothing touched its object since (no later act on it in the ledger, even one back to the same value, and the live value still the change\'s after); one that moved since is left as it is and named (cause changed_since, with changeId, changedBy and changedAt). An agent never overwrites a later change; a person may name such rows in overwrite (their cfc_ ids), recorded on the new row, in their own act only: an agent\'s overwrite is refused human_only before anything is drafted, and a Vorschlag carrying one is refused at its approval. Never restored, only named: runtime keys (runtime_key: start numbers, the bank account per currency; counters never move back), settings a package does not carry (not_portable), the company\'s own facts (company.<field>: IBAN, name, UID, VAT method, currency and the like), saved views, automation rules and templates (layer_not_in_package, with wayBack their own verbs), a row an agent may not apply directly (person_only: human-only, money-path or non-customize settings, releasing a draft field), a row its area\'s rule refuses (refused, with code). Answers outcome reverted or revert_partial with restored, alreadyRestored and notRestored; nothing restorable is refused revert_partial and writes nothing; unknown_change_set for a set this workspace does not hold. A revert of a revert is allowed. reason optional. Needs manage_settings and each row\'s own right. Idempotent on the key.',
      ctxSchema({ changeSet: STR, overwrite: { type: 'array', items: STR }, reason: STR, idempotencyKey: STR }, ['changeSet', 'idempotencyKey']),
      (ctx, input) => configRevert(ctx, input),
    ),
    // K1C-1, K1C-7: an agent's overwrite and an unknown change set are refused before anything is drafted.
    (ctx, input) => screenConfigRevert(ctx, input) ?? undefined),
  ];
}
