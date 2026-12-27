/**
 * Permission-denied state: a padlock panel stating the missing right.
 *
 * Glyph plus text, never colour alone. It names the right that is missing, so the operator knows exactly what to
 * request: from the engine's own `refusal`, or in the caller's `body`; a default sentence covers the generic case.
 *
 * A page rarely renders it by hand: `ErrorBanner` with `context="read"` shows it for every read refused for a missing
 * right (ui87, A5), so a page that hands its read's `error` over has its padlock.
 */
import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { usePadlockOnPage } from '../../lib/page-gate';
import { currentRoleView } from '../../lib/role-view';
import { LockGlyph } from './glyphs';
import { missingRightOf } from './missingRight';
import { hasMessage } from './refusalText';

export interface PermissionDeniedProps {
  /** Title copy override. Defaults to the shared no-access title. */
  title?: string;
  /** The specific missing right, or a full sentence. Defaults to the shared permission body. */
  body?: string;
  /** The engine's refusal: names the missing right in the words the roles page uses. */
  refusal?: Err;
  /** Optional escape hatch (e.g. "request access", "back to overview"), so the state is not a dead end. */
  action?: { label: string; onClick: () => void };
}

export function PermissionDenied({ title, body, refusal, action }: PermissionDeniedProps) {
  const t = useT();
  const right = missingRightOf(refusal);
  usePadlockOnPage(right);
  const named = right !== null && hasMessage(`capability.${right}`) ? t('states.permission.right', { right: t(`capability.${right}`) }) : undefined;
  return (
    <div className="state-panel panel" role="note">
      <LockGlyph className="state-glyph" size={24} />
      <h2 className="state-title">{title ?? t('states.permission.title')}</h2>
      <p className="state-body">{
        // Seen as a role (US-A24.32) it is the role that lacks the right, never the person who looks.
        currentRoleView() !== null ? t('states.permission.inView') : (body ?? named ?? t('states.permission.body'))
      }</p>
      {/*
        `btn--secondary`, deliberately NOT the accent. This action is an escape hatch out of a state
        the operator should not be in ("request access", "back to overview"), not the thing the
        screen wants them to do. Spending the accent here would say "do this" about a surface they
        cannot use. A real border still makes it unmistakably interactive, never a ghost.
      */}
      {action !== undefined && (
        <button type="button" className="btn btn--secondary" onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  );
}

/** Alias kept for callers that reach for the literal `Padlock` name. */
export const Padlock = PermissionDenied;
