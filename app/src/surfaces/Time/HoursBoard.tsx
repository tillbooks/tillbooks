/**
 * Option C "Fluss der Stunden" on the Zeit tab (UI pass 25.11.2026, kept on the owner's word as the value `flow` of
 * `projects.page_layout`): the hours as a board from Offen to Verrechnet. Each lane holds one card per person and
 * week with the week's sum; a card opens its entries BELOW the board (the Aufträge B idiom, D235).
 *
 * It reads the same `time_list` rows as the list and decides nothing: the lane is the engine's status, and
 * "Im Entwurf" is a billed hour whose invoice line sits on a document without a number yet (`frozenBy`).
 * That an hour is billed once stays with the engine (D239).
 */
import { useMemo, useState } from 'react';

import { useT, formatMoney } from '../../i18n';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { IconButton } from '../../components/IconButton';
import { VOCABULARY, type VocabularyIcon } from '../../components/icons';
import { usePref } from '../../lib/prefs';
import { formatMinutes, type TimeEntry } from './model';
import './HoursBoard.css';

type Lane = 'open' | 'submitted' | 'approved' | 'draft' | 'billed';
const LANES: readonly Lane[] = ['open', 'submitted', 'approved', 'draft', 'billed'];
/** A lane shows its newest cards and folds the rest behind "+N", so its act stays in view (STOP 3 B17). */
const LANE_CAP = 6;

/** The lane of one entry: approved and locked hours both wait to be billed. */
export function laneOf(e: TimeEntry): Lane {
  if (e.status === 'open') return 'open';
  if (e.status === 'submitted') return 'submitted';
  if (e.status === 'approved' || e.status === 'locked') return 'approved';
  return e.frozenBy?.documentId != null && e.frozenBy.documentNumber == null ? 'draft' : 'billed';
}

/** ISO week number of a YYYY-MM-DD day. */
export function isoWeek(day: string): number {
  const d = new Date(`${day}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d.getTime() - firstThursday.getTime()) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
}

export interface LaneAct {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

const LANE_GLYPH: Record<Lane, VocabularyIcon> = { open: 'share', submitted: 'approve', approved: 'open', draft: 'open', billed: 'download' };

interface Card {
  id: string;
  lane: Lane;
  userId: string;
  week: number;
  entries: TimeEntry[];
}

export function HoursBoard({
  entries,
  projectCode,
  personLabel,
  columns,
  acts,
}: {
  entries: readonly TimeEntry[];
  projectCode: (projectId: string) => string;
  personLabel: (userId: string) => string;
  columns: readonly TableColumn<TimeEntry>[];
  /** Each lane ends in its act, glyph and word (round 2 #37, N4); a lane without one the person may run has none. */
  acts: Partial<Record<Lane, LaneAct>>;
}) {
  const t = useT();
  const [laneValue] = usePref<string>('time.board_lane_value');
  const [openId, setOpenId] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<Lane>>(new Set());

  const cards = useMemo(() => {
    const byKey = new Map<string, Card>();
    for (const e of entries) {
      const lane = laneOf(e);
      const week = isoWeek(e.workDay);
      const id = `${lane}|${e.userId}|${e.workDay.slice(0, 4)}-${week}`;
      const card = byKey.get(id) ?? { id, lane, userId: e.userId, week, entries: [] };
      card.entries.push(e);
      byKey.set(id, card);
    }
    return [...byKey.values()].sort((a, b) => (b.entries[0]?.workDay ?? '').localeCompare(a.entries[0]?.workDay ?? ''));
  }, [entries]);

  const minutesOf = (list: readonly TimeEntry[]) => list.reduce((sum, e) => sum + (e.minutes ?? 0), 0);
  /** One figure per currency, never added across them. */
  const valueOf = (list: readonly TimeEntry[]) => {
    const map = new Map<string, number>();
    for (const e of list) if (e.valueMinor !== null && (laneValue === 'all' || e.billable)) map.set(e.rateCurrency, (map.get(e.rateCurrency) ?? 0) + e.valueMinor);
    return [...map.entries()].map(([c, v]) => formatMoney(v, c)).join(' · ');
  };
  const open = cards.find((c) => c.id === openId) ?? null;

  return (
    <div className="hours-board">
      <div className="hours-board__lanes" role="list" aria-label={t('time.board.label')}>
        {LANES.map((lane) => {
          const laneCards = cards.filter((c) => c.lane === lane);
          const laneEntries = laneCards.flatMap((c) => c.entries);
          const shownCards = unfolded.has(lane) ? laneCards : laneCards.slice(0, LANE_CAP);
          const rest = laneCards.length - shownCards.length;
          const laneSum = valueOf(laneEntries);
          return (
            <section key={lane} className="hours-board__lane" role="listitem" aria-label={t(`time.board.lane.${lane}`)}>
              <header className="hours-board__head">
                <span className="hours-board__title">{t(`time.board.lane.${lane}`)}</span>
                <span className="hours-board__sum t-num">{formatMinutes(minutesOf(laneEntries))}</span>
                <span className="hours-board__meta">
                  {t('time.board.entries', { count: String(laneEntries.length) })}
                  {lane !== 'open' && lane !== 'submitted' && laneSum !== '' ? ` · ${laneSum}` : ''}
                </span>
              </header>
              {shownCards.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`hours-board__card${openId === c.id ? ' hours-board__card--on' : ''}`}
                  aria-expanded={openId === c.id}
                  onClick={() => setOpenId(openId === c.id ? null : c.id)}
                >
                  <span className="hours-board__who">{t('time.board.card', { person: personLabel(c.userId), week: String(c.week) })}</span>
                  <span className="hours-board__projects">{[...new Set(c.entries.map((e) => projectCode(e.projectId)))].join(', ')}</span>
                  <span className="hours-board__figures">
                    <span className="t-num">{formatMinutes(minutesOf(c.entries))}</span>
                    {lane !== 'open' && lane !== 'submitted' && <span className="t-money">{valueOf(c.entries)}</span>}
                  </span>
                  {c.entries.some((e) => e.returnReason !== null) && <span className="hours-board__mark">{t('time.board.returned')}</span>}
                </button>
              ))}
              {rest > 0 && (
                <button
                  type="button"
                  className="hours-board__more"
                  title={t('time.board.more', { count: String(rest) })}
                  aria-label={t('time.board.more', { count: String(rest) })}
                  onClick={() => setUnfolded(new Set([...unfolded, lane]))}
                >
                  +{rest}
                </button>
              )}
              {acts[lane] !== undefined && laneCards.length > 0 && <LaneActButton lane={lane} act={acts[lane] as LaneAct} />}
            </section>
          );
        })}
      </div>
      {open !== null && (
        <div className="hours-board__under">
          <div className="hours-board__underHead">
            <b>{t('time.board.card', { person: personLabel(open.userId), week: String(open.week) })}</b>
            <span className="t-num">{formatMinutes(minutesOf(open.entries))}</span>
            <span className="hours-board__spacer" />
            <IconButton icon="close" name={t('time.board.close')} context={t('time.board.card', { person: personLabel(open.userId), week: String(open.week) })} small onClick={() => setOpenId(null)} />
          </div>
          <LaneEntries columns={columns} rows={open.entries} />
        </div>
      )}
    </div>
  );
}

/** The entries of the opened card, on the shared list. The card's head counts them all, and a filter would follow to the next card. */
function LaneEntries({ columns, rows }: { columns: readonly TableColumn<TimeEntry>[]; rows: readonly TimeEntry[] }) {
  const t = useT();
  const list = useTableList<TimeEntry>({ id: 'time.board', columns, rows, rowKey: (e) => e.id, loads: 'all', filterable: false });
  return <DataTable list={list} caption={t('time.tableCaption')} />;
}

function LaneActButton({ lane, act }: { lane: Lane; act: LaneAct }) {
  const Glyph = VOCABULARY[LANE_GLYPH[lane]].glyph;
  return (
    <button type="button" className="btn btn--ghost btn--sm hours-board__act" disabled={act.disabled} onClick={act.onClick}>
      <Glyph size={16} aria-hidden="true" />
      {act.label}
    </button>
  );
}

export default HoursBoard;
