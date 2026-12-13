/**
 * G23 (D230), form layouts and the configuration package: eleven verbs (three writes, eight reads), defined here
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
      'Export this workspace\'s setup as one configuration package (G23, format till.config): every stored portable setting (a value equal to the default is a pin), the form layouts and the live custom field definitions, plus the installed plugins as information. Never a record value or a secret; settings that describe this computer or act on this book (the Belegnummer keys) stay out. Canonical JSON (sorted keys), so the same setup gives the same package and packageSha256. skipped names every stored value left out: one that no longer fits its setting, or one still stored under a retired setting name (why retired). meta { id, label } is optional.',
      ctxSchema({ meta: OBJ }),
      (ctx, input) => configExport(ctx, input),
    ),
    ctxAction(
      'config_diff',
      'read',
      'Preview a configuration package against this workspace (or against base, a second package): items [{ layer settings | forms | fields, path, change add | change | pin, from, to, words in de-CH and en, moneyPath, humanOnly, askFirst, widensAgent }], refusals (any refusal refuses the whole package: an unknown key, a value outside its schema or its list rule, a missing capability, an invalid form layout, a field G00 would refuse or one archived or a draft here), retired (keys a build retired; mapped to the successor or dropped), notApplied (settings for another computer or another book, plugins not installed), removed (only with base), same, kept (what the workspace holds and the package does not name stays), calls (the per-item settings_set, forms_set and define_field calls an AGENT makes to set the package up, each with its route in words: the agent never calls config_apply), and previewSha256 for config_apply. Pure, writes nothing.',
      ctxSchema({ package: OBJ, base: OBJ }, ['package']),
      (ctx, input) => configDiff(ctx, input),
    ),
    ctxAction(
      'config_apply',
      'write:reversible:human-only',
      'Apply a whole configuration package, PERSON ONLY (Einstellungen > Konfiguration): an agent seat or a plugin call is refused human_only (reason person_only) and sets the package up through the calls config_diff lists. expectPreviewSha256 is config_diff\'s previewSha256; the preview is computed again in this call and a different digest is preview_stale (with the fresh digest), any refusal package_refused (with the list). All or nothing in one transaction; overlay (what the package does not name stays); idempotent (a second apply changes nothing). Each setting, form and field is written through its own layer; each setting and form change keeps a history row naming the package (a field definition keeps none, as by hand); one audit row and one apply-log row per package. Needs manage_settings and each item\'s own capability. The way back is each item\'s own verb with the from the preview listed.',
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
  ];
}
