/**
 * G00's ten verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` precedent).
 *
 * Seven writes and three reads. The four that four shipped capabilities have been waiting on,
 * `define_field`, `set_field_value`, `create_saved_view` and `list_saved_views`, sat in
 * `PENDING_TOOLS` in `test/specs/spec-code-drift.test.mjs` while A09, A10, A11 and A14 named them in
 * their own §5 tables. Registering them here is what turns those four spec claims from a promise into
 * a checked fact, and the pending list shrinks in the same commit.
 *
 * As with `fx-actions.ts`, `support-actions.ts` and `permission-actions.ts`, the helpers arrive as a
 * parameter rather than an import, so the module graph stays acyclic: `registry.ts` imports this file
 * and this file must not import it back.
 *
 * THE `value` FIELD ON `set_field_value` IS DELIBERATELY UNTYPED IN THE SCHEMA. Its legal shape is
 * whatever the field's own `type` says, which is a row in the database and not something a static
 * JSON Schema can express. Declaring it `string` would make the boundary type check in `registry.ts`
 * reject every legitimate `bool`, `number` and `multiselect` value before the engine ever saw it, so
 * the schema stays open and `fields.ts` is the single validator. That is the same division every
 * other verb uses: the schema catches shape, the engine catches meaning.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import { err, ok, type Result } from '../core/result.js';
import {
  archiveField,
  confirmField,
  createSavedView,
  defineField,
  deleteSavedView,
  listFieldDefs,
  listFieldKinds,
  listFieldValues,
  listSavedViews,
  restoreField,
  setFieldValue,
  updateField,
  updateSavedView,
} from '../core/customization/index.js';
import { readCapabilityForKind } from '../core/access/index.js';
import { MAX_FIELD_VALUE_RECORDS } from '../core/customization/fields.js';
import { ownFieldsTold } from '../core/customization/ownValues.js';
import { reachableRecords } from '../core/access/recordReaders.js';
import type { ActionKind } from './actionKind.js';
import { OPTION_PLACES, SAVED_VIEW_EXPECTED, SAVED_VIEW_PATCH } from './nested-schemas.js';

export interface CustomizationActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  BOOL: { readonly type: 'boolean' };
  INT: { readonly type: 'integer' };
}

/**
 * A value of an own field stands on its record, so it is read like the record: where the list of a kind shows only the
 * caller's own rows, a colleague's row answers as one that holds no value, the same as an id nobody has.
 */
function valuesOfReachable(ctx: WorkspaceContext, input: Parameters<typeof listFieldValues>[1]): Result {
  const { entityKind, entityId, entityIds } = input;
  if (entityIds !== undefined) {
    const many = Array.isArray(entityIds) && entityIds.length <= MAX_FIELD_VALUE_RECORDS && entityIds.every((id) => typeof id === 'string');
    return listFieldValues(ctx, many ? { ...input, entityIds: reachableRecords(ctx, entityKind, entityIds) } : input);
  }
  if (typeof entityId === 'string' && reachableRecords(ctx, entityKind, [entityId]).length === 0) return ok({ entityKind, entityId, values: [] });
  const read = listFieldValues(ctx, input);
  return read.ok && typeof entityId === 'string' ? ok({ ...read, ...ownFieldsTold(ctx, entityKind, entityId) }) : read;
}

/** The G00 verbs, in append order. */
export function customizationActions(h: CustomizationActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, BOOL, INT } = h;
  const OBJ = { type: 'object' } as const;
  // A custom value's legal shape is whatever its field's `type` row says, which no static schema can
  // express. `anyOf` declares the union the conformance gate requires while leaving the boundary type
  // check in `registry.ts` with nothing to reject (it reads `.type`, which is absent here), so
  // `fields.ts` stays the single validator: the schema catches shape, the engine catches meaning.
  const ANY_VALUE = {
    anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'array' }],
  } as const;
  const STR_LIST = { type: 'array', items: STR } as const;
  const ANY_LIST = { type: 'array' } as const;

  return [
    ctxAction(
      'define_field',
      'write:correctable:internal',
      'Define a typed custom field on any registered entity. Leave key out for a new field: the engine makes it from the name (labelI18n de-CH; en may be left out too), never touches an existing field, and refuses a name that is there already (field_name_taken with its fieldDefId, or field_name_builtin for one TILL ships). With a key it replaces that field with the whole definition, both names included; newField true says it is a new one, so a key that is taken is refused (field_key_taken). update_field changes only what you name. The key may not shadow a column the entity already has, and once any value is stored the type is frozen (changing it would silently corrupt what is already there). A select option dropped while records still hold it is retired (retiredOptions): those records keep it, no new value may pick it, and naming it again brings it back. A field defined by the agent actor lands as a draft and is invisible until confirm_field releases it.',
      ctxSchema(
        {
          entityKind: STR,
          key: STR,
          newField: BOOL,
          labelI18n: OBJ,
          type: STR,
          options: STR_LIST,
          required: BOOL,
          defaultValue: ANY_VALUE,
          sort: INT,
          idempotencyKey: STR,
        },
        ['entityKind', 'labelI18n', 'type'],
      ),
      (ctx, input) => defineField(ctx, input as unknown as Parameters<typeof defineField>[1]),
    ),
    ctxAction(
      'confirm_field',
      'write:correctable:internal',
      'Release a draft custom field so every screen and every caller can see it: the human half of draft-by-default. Confirming a field that is already live is a successful no-op.',
      ctxSchema({ fieldDefId: STR, idempotencyKey: STR }, ['fieldDefId']),
      (ctx, input) => confirmField(ctx, input as unknown as { fieldDefId: string; idempotencyKey?: string }),
    ),
    ctxAction(
      'archive_field',
      'write:correctable:internal',
      'Archive a custom field so it stops being offered as an input. Never a delete: every value already stored survives and stays readable through list_field_values. Returns how many saved views still name the field, so the caller can warn rather than be surprised later.',
      ctxSchema({ fieldDefId: STR, idempotencyKey: STR }, ['fieldDefId']),
      (ctx, input) => archiveField(ctx, input as unknown as { fieldDefId: string; idempotencyKey?: string }),
    ),
    ctxAction(
      'restore_field',
      'write:correctable:internal',
      'Bring an archived custom field back: it is offered again, with every value it held. A draft that was archived comes back as a draft. The way back is archive_field.',
      ctxSchema({ fieldDefId: STR, idempotencyKey: STR }, ['fieldDefId']),
      (ctx, input) => restoreField(ctx, input as unknown as Parameters<typeof restoreField>[1]),
    ),
    ctxAction(
      'update_field',
      'write:reversible:internal',
      'Change one custom field, only in what you name: labelI18n (one language or more; a blank one goes, a blank English one follows the German), required, defaultValue (null takes it away), sort, addOptions, dropOptions, optionOrder, placeOptions (single values, each right after another or first), and type while no record holds a value. An option records still hold is retired, never lost. Answers before: the input that takes back what this call changed and nothing else. The same again writes nothing.',
      ctxSchema(
        { fieldDefId: STR, labelI18n: OBJ, type: STR, addOptions: STR_LIST, dropOptions: STR_LIST, optionOrder: STR_LIST, placeOptions: OPTION_PLACES, required: BOOL, defaultValue: ANY_VALUE, sort: INT, idempotencyKey: STR },
        ['fieldDefId'],
      ),
      (ctx, input) => updateField(ctx, input as unknown as Parameters<typeof updateField>[1]),
    ),
    ctxAction(
      'list_field_kinds',
      'read',
      'The kinds of record you may read that can carry custom fields, each with how many it has: fields, drafts, archived.',
      ctxSchema({}),
      (ctx) => listFieldKinds(ctx, (kind) => ctx.capabilities.assert(readCapabilityForKind(kind)).ok),
    ),
    ctxAction(
      'list_field_defs',
      'read',
      'List the custom fields defined on an entity kind, in display order. Archived fields and unconfirmed drafts are excluded unless asked for. withCounts adds records (how many there are) and, per field, filled (how many of them hold a value), held (stored values, archived records included: while there is one the type is fixed) and, for a choice, optionCounts (stored values per option). Who may not read every record of the kind gets no numbers and withheld instead.',
      ctxSchema({ entityKind: STR, includeArchived: BOOL, includeDrafts: BOOL, withCounts: BOOL }, ['entityKind']),
      (ctx, input) =>
        listFieldDefs(ctx, input as unknown as Parameters<typeof listFieldDefs>[1]),
    ),
    ctxAction(
      'set_field_value',
      'write:reversible:internal',
      'Set one custom field value on one record, validated against the field type (a money value is an integer Rappen count, a date is ISO-8601, a select value is one of its options). Passing null clears the value. Requires whatever capability editing that entity itself requires, never a G00 capability: a custom field is not a side door.',
      ctxSchema({ entityKind: STR, entityId: STR, fieldKey: STR, value: ANY_VALUE, idempotencyKey: STR }, [
        'entityKind',
        'entityId',
        'fieldKey',
      ]),
      (ctx, input) => {
        const at = input as unknown as Parameters<typeof setFieldValue>[1];
        if (reachableRecords(ctx, at.entityKind, [at.entityId]).length === 0) return err('entity_not_found', { entityKind: at.entityKind, entityId: at.entityId });
        return setFieldValue(ctx, at);
      },
    ),
    ctxAction(
      'list_field_values',
      'read',
      "Read every custom field value stored on one record, archived fields included and labelled as archived. This is how a retired field's data stays reachable after it stops rendering as an input. ownFieldsMissing names the compulsory fields that hold no value. For a list pass entityIds instead of entityId (500 at most): the answer is records, each record id with its live field values by field key.",
      ctxSchema({ entityKind: STR, entityId: STR, entityIds: STR_LIST }, ['entityKind']),
      (ctx, input) =>
        valuesOfReachable(ctx, input as unknown as Parameters<typeof listFieldValues>[1]),
    ),
    ctxAction(
      'create_saved_view',
      'write:reversible:ui-state',
      'Save a named filter, sort, column set and layout over an entity list. The view belongs to the calling session unless shared is true, which publishes it to everyone in the workspace and requires manage_saved_views. A filter no list reads is refused invalid_filters, naming unknown and known. With tableId it is a view of one table of the Studio (US-G00.17): columns in their order, widths in px per column, sort [{key, dir}], filters one text per column as typed into its head (>100, Muster). A name stands once per table among your own views and the shared ones (view_name_taken).',
      ctxSchema(
        {
          entityKind: STR,
          tableId: STR,
          name: STR,
          filters: OBJ,
          sort: ANY_LIST,
          columns: STR_LIST,
          widths: OBJ,
          layout: STR,
          shared: BOOL,
          isDefault: BOOL,
          idempotencyKey: STR,
        },
        ['entityKind', 'name'],
      ),
      (ctx, input) => createSavedView(ctx, input as unknown as Parameters<typeof createSavedView>[1]),
    ),
    ctxAction(
      'update_saved_view',
      'write:reversible:ui-state',
      'Patch a saved view. A personal view may only be changed by the session that owns it; a workspace-shared one, and publishing a personal one, require manage_saved_views. For a view of a table, expected holds what you saw of the parts you change (columns, widths, sort, filters, name): a part somebody changed since refuses the call with view_changed_since and the view as it is now.',
      ctxSchema({ viewId: STR, patch: SAVED_VIEW_PATCH, expected: SAVED_VIEW_EXPECTED, idempotencyKey: STR }, ['viewId', 'patch']),
      (ctx, input) => updateSavedView(ctx, input as unknown as Parameters<typeof updateSavedView>[1]),
    ),
    ctxAction(
      'delete_saved_view',
      'write:final:ui-state',
      'Delete a saved view outright. A true delete rather than an archive, because a view mints no state and holds no history; deleting a shared one requires manage_saved_views. The answer holds savedView, the view as it was: create_saved_view with it brings it back under a new id.',
      ctxSchema({ viewId: STR, idempotencyKey: STR }, ['viewId']),
      (ctx, input) => deleteSavedView(ctx, input as unknown as { viewId: string; idempotencyKey?: string }),
    ),
    ctxAction(
      'list_saved_views',
      'read',
      "List the saved views available for an entity kind: this session's own first, then the workspace-shared ones. Another session's personal views are never returned. With tableId the views of that table of the Studio, without it the ones a list verb takes as savedViewId.",
      ctxSchema({ entityKind: STR, tableId: STR }, ['entityKind']),
      (ctx, input) => listSavedViews(ctx, input as unknown as { entityKind: string; tableId?: string }),
    ),
  ];
}
