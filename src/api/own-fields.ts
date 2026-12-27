/** US-G00.10: how a verb that creates a record takes its own fields, and what it says to a compulsory one left empty. */

import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { fieldAnswerForReader } from '../core/customization/fields.js';
import { ownFieldsProblem } from '../core/customization/ownValues.js';
import { keySpent } from '../core/sales/itemExpected.js';

/** A true map: its keys are the keys of the fields the company defined. */
export const CUSTOM_FIELDS = {
  type: 'object',
  description:
    'the own fields of the record by field key (list_field_defs), stored with it; a field left out begins with its start value, null leaves it empty. The answer names an empty compulsory field in ownFieldsMissing; with customization.required_missing on stop the call is refused own_fields_missing instead (a document is stored as a draft and refused when it is issued). Needs the right to read the kind of record',
} as const;

/**
 * Refused before anything is written or drafted. A key that already wrote is answered with what it did then, whatever
 * is compulsory by now.
 */
export function ownFieldsRefusal(ctx: WorkspaceContext, kind: string, verb: string, input: Record<string, unknown>): Result | undefined {
  return keySpent(ctx, verb, input['idempotencyKey']) ? undefined : ownFieldsProblem(ctx, kind, input['customFields']);
}

/** Creates with own fields: refused before the verb remembers its key, and a remembered answer is cut to what THIS caller reads. */
export function creatingWithOwnFields(ctx: WorkspaceContext, kind: string, verb: string, input: Record<string, unknown>, create: () => Result): Result {
  return ownFieldsRefusal(ctx, kind, verb, input) ?? fieldAnswerForReader(ctx, verb, create());
}
