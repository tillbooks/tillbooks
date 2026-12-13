/**
 * C3 (D118): the quiet provenance line, one component for every detail view.
 *
 * A35 already records WHO did a thing and by which verb; the surfaces never showed it. This is that
 * fact, placed at the point of judgement (the detail, not a glyph column on every list row, which
 * would be a wall of noise no one reads). It answers three questions and no more: who acted (a member
 * seat, or the agent), by what act and when, and where the full A35 trace is.
 *
 * IT IS QUIET BY LAW (brand DESIGN.md, and the audit's own wording): neutral ink, a calm glyph, never
 * a coloured badge. An agent origin is named in words ("durch den Agenten"), never signalled by
 * colour alone. The trace link renders ONLY when a trace exists (an agent-authored row); a plain
 * human edit carries actor and time and no link, because there is no agent trace to point at.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { useT, formatDate } from '../i18n';
import { useOptionalClient } from '../lib/client-context';
import { isErr } from '../lib/client';
import { displayName, type SeatMember } from '../lib/displayName';
import { useOptionalWorkspaceId } from '../app/workspace';
import { AgentMarkGlyph, PointGlyph } from './icons';
import './Provenance.css';
import { bookDayOf } from '../lib/bookDay';

/** Who a row came from. `import` is a migrated row; `unknown` is an actor the read did not name. */
export type ProvenanceOrigin = 'human' | 'agent' | 'import' | 'unknown';

export interface ProvenanceProps {
  origin: ProvenanceOrigin;
  /** The acting member seat, or null when the read model does not name one. */
  actor?: string | null;
  /**
   * The act, humanized by the caller (a verb label or a short phrase like "Entwurf angenommen"). It
   * is shown parenthetically after the actor. Optional: absent when the surface has only who and when.
   */
  action?: string | null;
  /** ISO date or datetime. Rendered as TT.MM.JJJJ; anything shorter than a date is shown verbatim. */
  timestamp: string;
  /**
   * A link INTO the A35 trace for an agent-authored row (e.g. `/agent?session=...`). Rendered only
   * when present, so a human edit shows no link. When absent on an agent origin, no link is invented.
   */
  traceHref?: string;
}

/** TT.MM.JJJJ for a real ISO date; the raw value for anything the formatter cannot parse. */
function shownDate(timestamp: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(timestamp) ? formatDate(bookDayOf(timestamp)) : timestamp;
}

/**
 * The roster, read once where a client and a workspace exist (UI pass 25.11.2026: raw actor ids such as
 * `user_7` reached the screen in Einkauf and Kreditoren). Fails open to an empty roster, which still
 * names a seat by its kind ("Person 3", "MCP-Agent"), never by its raw id.
 */
function useRoster(): readonly SeatMember[] {
  const client = useOptionalClient();
  const workspaceId = useOptionalWorkspaceId();
  const [members, setMembers] = useState<readonly SeatMember[]>([]);
  useEffect(() => {
    let live = true;
    if (client === null || workspaceId === null) return undefined;
    void client.call('list_members', { workspaceId }).then((response) => {
      if (!live || isErr(response.body)) return;
      setMembers((response.body as unknown as { members?: readonly SeatMember[] }).members ?? []);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return members;
}

/**
 * A seat id the roster or the seat rules can name becomes that name ("Mara Keller", "Person 3", "MCP-Agent");
 * an actor the caller already sent as a name (no id shape the rules know) renders as sent.
 */
function seatLabel(actor: string, roster: readonly SeatMember[], t: ReturnType<typeof useT>): string {
  const seat = displayName(actor, roster, t);
  return seat.resolved || seat.label !== t('seat.unknown') ? seat.label : actor;
}

export function Provenance({ origin, actor, action, timestamp, traceHref }: ProvenanceProps) {
  const t = useT();
  const roster = useRoster();

  // Who: the agent is named in words; a human/import row names its seat when the read gave one.
  // The D13 `studio` seat is a transport, not a person, and printing its raw key ("Erfasst durch
  // studio", J3.5) is the DESIGN.md "humanize machine labels" violation; it is named in words. A
  // real member seat is named through the roster (`displayName`): a member's name, else its seat kind
  // ("Person 3", "MCP-Agent", "Unbekannte Person"), never the raw id.
  const who =
    origin === 'agent'
      ? t('provenance.byAgent')
      : origin === 'import'
        ? t('provenance.byImport')
        : actor === 'studio'
          ? t('provenance.byStudio')
          : actor !== null && actor !== undefined && actor !== ''
            ? t('provenance.byActor', { actor: seatLabel(actor, roster, t) })
            : t('provenance.byUnknown');

  return (
    <p className="provenance" data-origin={origin}>
      {origin === 'agent' ? (
        <AgentMarkGlyph className="provenance-glyph" size={16} />
      ) : (
        <PointGlyph className="provenance-glyph" size={16} />
      )}
      <span className="provenance-text">
        {who}
        {action !== null && action !== undefined && action !== '' ? ` (${action})` : ''}
        {', '}
        {shownDate(timestamp)}
      </span>
      {traceHref !== undefined && (
        <Link className="provenance-trace" to={traceHref}>
          {t('provenance.trace')}
        </Link>
      )}
    </p>
  );
}
