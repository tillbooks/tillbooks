/**
 * D204, THE REASON ROUTE: whether the Studio offers a reason field at all. The workspace setting
 * `audit.ask_reason` (D172) is `never` (the default: no field anywhere) or `optional` (an optional note
 * that never disables a button). No value makes a reason mandatory, and the engine never refuses for a
 * missing one (A03 §11). A live value (`useSetting`); `never` while unread or unreadable, so a surface
 * that has not heard back shows the calm default rather than a field it may not need.
 */
import { useOptionalWorkspaceId } from '../app/workspace';
import { useSetting } from './useSetting';

export const ASK_REASON_SETTING = 'audit.ask_reason';

/** True when the workspace asks for an optional reason (`audit.ask_reason = optional`). */
export function useAskReason(): boolean {
  return useSetting(useOptionalWorkspaceId(), ASK_REASON_SETTING) === 'optional';
}

/** A reason as the engine takes it: trimmed, and absent when blank (D204). */
export function optionalReason(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
