/**
 * GATES BEFORE THE FILE AND BEFORE THE MARK (A05 §2b.4, build 1). A rule that stops `vat_export_ech0217` or `vat_mark_filed` is one
 * file with one entry in a list here; nobody opens the two verbs for it. The first refusal is the answer.
 *
 * The mark has one gate: lines across a change nobody answered. The export needs none for them, the return it reads refuses already.
 * A period whose months are all filed is not asked: its call replays.
 */

import type { WorkspaceContext } from '../context.js';
import type { Err } from '../result.js';
import { openLinesRefusal } from './across/frame.js';

export interface GateSpan {
  readonly periodStart: string;
  readonly periodEnd: string;
}

/** `input` is the call as it came, so a gate can read an acknowledgement a person gave with it. */
export type ReturnGate = (ctx: WorkspaceContext, span: GateSpan, input: Readonly<Record<string, unknown>>) => Err | undefined;

export const FILE_GATES: ReturnGate[] = [];
export const MARK_GATES: ReturnGate[] = [(ctx, span) => openLinesRefusal(ctx, span.periodStart, span.periodEnd)];

export function stoppedBy(gates: readonly ReturnGate[], ctx: WorkspaceContext, span: GateSpan, input: object): Err | undefined {
  for (const gate of gates) {
    const refusal = gate(ctx, span, input as Readonly<Record<string, unknown>>);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}
