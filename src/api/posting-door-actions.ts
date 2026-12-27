/**
 * G24 K6b (US-G24.46), the one door's read: `posting_events_list`, generated from `POSTING_EVENTS`
 * (`core/ledger/postingRules/door.ts`). Defined here and spread into `ACTIONS` as one line (the
 * `journalNumberingActions` precedent). No write verb: the existing posting verbs call the door.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { postingEventsList } from '../core/ledger/postingRules/door.js';
import type { ActionKind } from './actionKind.js';

export interface PostingDoorActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
}

export function postingDoorActions(h: PostingDoorActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema } = h;
  return [
    ctxAction(
      'posting_events_list',
      'read',
      'List the declared posting events the engine posts through its one door (G24): each event with the door function it goes through, its area, the kind of each of its lines (explicit: the account the poster chose; role and copy arrive with posting rules), the roles and amounts it declares for a rule to target (none yet) and the dedicated events that correct it (a reversal corrects every event). The list is the same for every workspace and writes nothing.',
      ctxSchema(),
      (ctx) => postingEventsList(ctx),
    ),
  ];
}
