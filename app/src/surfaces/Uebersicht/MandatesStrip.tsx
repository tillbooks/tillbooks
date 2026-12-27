/**
 * F-13 (friction ledger, Phase 2), story J2.5: the mandates strip, the Treuhänder's cross-mandate
 * attention view on the ONE personalised home (D118 A5).
 *
 * THE DEFECT IT ENDS. A member of several workspaces had no surface that said which mandate needed
 * them: the switcher listed names only, so Reto opened each mandate to read its "Wartet auf dich"
 * strip (measured S 2 per mandate against the story's one screen). This strip lists every mandate
 * the session may open with that mandate's waiting count, read through the SAME `attention_summary`
 * the per-workspace strip and the rail badge read, one call per mandate, in parallel. One click
 * switches; the current mandate is marked, never re-opened.
 *
 * WHERE IT LIVES, AND WHERE IT DOES NOT. It renders on `/overview` only, above the tile wall, and
 * only from three mandates (K-03, D137): a solo owner never sees a one-row list of themselves, and two
 * mandates read their counts in the rail switcher's menu instead of a second switcher here.
 * It is not a second rail and not a rail lane: the Favoriten lane stays the rail's only personal
 * surface (DESIGN.md, D118 A3), and this strip is the home's own composition of an existing read.
 *
 * HONESTY. A count is the engine's `total`, never a list length; a denied read (`total: null`) shows
 * the name alone (the padlock is explained on the hub, not here); a failed read is a muted retry on
 * that row, never a zero. Beyond `EAGER_CAP` mandates the counts are read on demand behind one
 * disclosure, so a Treuhänder with forty mandates does not fire forty reads on every home load.
 *
 * ONE FIELD (pick u1, owner, 23.12.2026; `overview.mandates`, default `field`): eleven companies took three lines. One
 * field says how many wait and opens the list below itself, the busiest first, with a search. It must know every count to
 * say that, so it reads them all, `AT_ONCE` at a time, and opening it reads them again. `strip` keeps the buttons.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspace } from '../../app/workspace';
import { useT } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { Combobox } from '../../components/AccountCombobox';
import { FloatingCard } from '../../components/FloatingCard';
import { ChevronDownGlyph } from '../../components/icons';
import './MandatesStrip.css';

/** How many mandates read their count eagerly; the rest wait behind the disclosure. */
export const EAGER_CAP = 8;

/**
 * The strip appears from THREE mandates (K-03, D137). With two, it repeated the rail switcher 90px
 * below it (the same two names, only with counts); the counts now ride the switcher's menu rows, and
 * the strip is kept for the Treuhänder whose list is longer than a menu comfortably shows.
 */
export const MIN_MANDATES = 3;

/** How many counts the field reads at the same time. */
export const AT_ONCE = 4;

interface MandateRow {
  workspaceId: string;
  name: string;
}

type Count = { status: 'loading' } | { status: 'error' } | { status: 'ok'; total: number | null };

/** The rows `list_workspaces` answers, read defensively: an unreadable list is "no strip". */
function parseMandates(body: unknown): MandateRow[] | null {
  if (body === null || typeof body !== 'object') return null;
  const list = (body as { workspaces?: unknown }).workspaces;
  if (!Array.isArray(list)) return null;
  const rows: MandateRow[] = [];
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue;
    const w = raw as Record<string, unknown>;
    if (w.archived === true) continue;
    if (typeof w.workspaceId !== 'string' || w.workspaceId === '') continue;
    rows.push({ workspaceId: w.workspaceId, name: typeof w.name === 'string' && w.name !== '' ? w.name : w.workspaceId });
  }
  return rows;
}

/** `onSeveral` hears whether there are enough companies for it to show, so the page gear offers its choice only then. */
export function MandatesStrip({ onSeveral }: { onSeveral?: (several: boolean) => void }) {
  const client = useClient();
  const [shape] = usePref<string>('overview.mandates');
  const [mandates, setMandates] = useState<MandateRow[] | null>(null);

  useEffect(() => {
    let live = true;
    void client.call('list_workspaces', {}).then((response) => {
      if (!live) return;
      setMandates(isErr(response.body) ? null : parseMandates(response.body));
    });
    return () => {
      live = false;
    };
  }, [client]);

  const several = mandates !== null && mandates.length >= MIN_MANDATES;
  useEffect(() => onSeveral?.(several), [several, onSeveral]);

  if (mandates === null || !several) return null;
  return shape === 'strip' ? <Strip mandates={mandates} /> : <OneField mandates={mandates} />;
}

/** The counts by company, and the read of one of them. A count in hand stays while it is read again. */
function useCounts(): [Record<string, Count>, (id: string) => Promise<Count>] {
  const client = useClient();
  const [counts, setCounts] = useState<Record<string, Count>>({});
  const readCount = useCallback(
    async (id: string): Promise<Count> => {
      setCounts((c) => (c[id]?.status === 'ok' ? c : { ...c, [id]: { status: 'loading' } }));
      const response = await client.call('attention_summary', { workspaceId: id, topLimit: 1 });
      const total = (response.body as { total?: unknown }).total;
      const count: Count = isErr(response.body) ? { status: 'error' } : { status: 'ok', total: typeof total === 'number' ? total : null };
      setCounts((c) => ({ ...c, [id]: count }));
      return count;
    },
    [client],
  );
  return [counts, readCount];
}

/** The waiting number of a company, 0 where nothing is known of it. */
const waitingOf = (count: Count | undefined): number => (count?.status === 'ok' ? (count.total ?? 0) : 0);

function OneField({ mandates }: { mandates: readonly MandateRow[] }) {
  const t = useT();
  const { workspaceId, setWorkspaceId } = useWorkspace();
  const [counts, readCount] = useCounts();
  const [open, setOpen] = useState(false);
  // The order of the list and the number on the field move once a reading is complete, never row by row under the pointer.
  const [read, setRead] = useState<Record<string, Count> | null>(null);
  const reading = useRef(0);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);

  const readAll = useCallback(async () => {
    reading.current += 1;
    const mine = reading.current;
    const queue = mandates.map((m) => m.workspaceId);
    // What this reading itself was answered: a render may still be on its way when the last count is in.
    const found: Record<string, Count> = {};
    const take = async (): Promise<void> => {
      for (let id = queue.shift(); id !== undefined && reading.current === mine; id = queue.shift()) found[id] = await readCount(id);
    };
    await Promise.all(Array.from({ length: AT_ONCE }, take));
    if (reading.current === mine) setRead(found);
  }, [mandates, readCount]);

  useEffect(() => {
    void readAll();
    return () => {
      reading.current += 1;
    };
  }, [readAll]);

  // A press outside closes it; the card is in the overlay layer, so both elements are asked.
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: PointerEvent): void => {
      const at = e.target as Node;
      if (anchor.current?.contains(at) !== true && card.current?.contains(at) !== true) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  const close = (): void => {
    setOpen(false);
    anchor.current?.focus();
  };

  const some = read === null ? 0 : mandates.filter((m) => waitingOf(read[m.workspaceId]) > 0).length;
  // «None» only when every count is known: one that failed or may not be read is no zero, so the field names the companies.
  const known = (count: Count | undefined): boolean => count?.status === 'ok' && count.total !== null;
  const waiting = read === null || (some === 0 && !mandates.every((m) => known(read[m.workspaceId]))) ? null : some;
  const words = (count: Count | undefined): string => {
    if (count === undefined || count.status === 'loading') return t('dashboard.mandates.loading');
    if (count.status === 'error') return t('dashboard.mandates.error');
    if (count.total === null) return '';
    if (count.total === 0) return t('dashboard.mandates.allClear');
    if (count.total === 1) return t('dashboard.mandates.countOne');
    return t('dashboard.mandates.count', { count: count.total > 99 ? '99+' : String(count.total) });
  };
  const sorted = [...mandates].sort((a, b) => waitingOf(read?.[b.workspaceId]) - waitingOf(read?.[a.workspaceId]) || a.name.localeCompare(b.name));

  return (
    <nav className="mandates" aria-label={t('dashboard.mandates.label')}>
      <button
        type="button"
        ref={anchor}
        className="mandates-btn mandates-btn--field"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open) void readAll();
          setOpen(!open);
        }}
      >
        <span className="mandates-name">
          {waiting === null
            ? t('dashboard.mandates.all', { count: mandates.length })
            : t(`dashboard.mandates.field.${waiting === 0 ? 'none' : waiting === 1 ? 'one' : 'other'}`, { count: waiting })}
        </span>
        <ChevronDownGlyph size={16} aria-hidden="true" />
      </button>
      <FloatingCard open={open} anchorRef={anchor} cardRef={card} align="start" estimate={400} follow dialog onDismiss={() => setOpen(false)} className="picker-pop mandates-pop" aria-label={t('dashboard.mandates.label')}>
        <Combobox
          inline
          autoFocus
          ariaLabel={t('dashboard.mandates.search')}
          placeholder={t('dashboard.mandates.search')}
          inputClassName="picker-pop__search"
          options={sorted.map((m) => ({ id: m.workspaceId, label: m.name, trailing: words(counts[m.workspaceId]) }))}
          value={workspaceId ?? ''}
          noMatchLabel={t('dashboard.mandates.noMatch')}
          onChange={(id) => {
            close();
            if (id !== workspaceId) setWorkspaceId(id);
          }}
          onDismiss={close}
        />
      </FloatingCard>
    </nav>
  );
}

function Strip({ mandates }: { mandates: readonly MandateRow[] }) {
  const t = useT();
  const { workspaceId, setWorkspaceId } = useWorkspace();
  const [counts, readCount] = useCounts();
  const [showAll, setShowAll] = useState(false);
  // The ids whose read is in flight or done, so a re-render never fires a second read for a row.
  const requested = useRef<Set<string>>(new Set());

  // Read the eager rows once the list is known; the lazy tail reads when the disclosure opens.
  useEffect(() => {
    const wanted = showAll ? mandates : mandates.slice(0, EAGER_CAP);
    for (const m of wanted) {
      if (requested.current.has(m.workspaceId)) continue;
      requested.current.add(m.workspaceId);
      void readCount(m.workspaceId);
    }
  }, [mandates, showAll, readCount]);

  const visible = showAll ? mandates : mandates.slice(0, EAGER_CAP);
  const hidden = mandates.length - visible.length;

  return (
    <nav className="mandates" aria-label={t('dashboard.mandates.label')}>
      <ul className="mandates-list">
        {visible.map((m) => {
          const current = m.workspaceId === workspaceId;
          const count = counts[m.workspaceId] ?? { status: 'loading' as const };
          return (
            <li key={m.workspaceId} className={current ? 'mandates-row mandates-row--current' : 'mandates-row'}>
              <button
                type="button"
                className="mandates-btn"
                aria-current={current ? 'true' : undefined}
                aria-label={current ? undefined : t('dashboard.mandates.switchTo', { name: m.name })}
                onClick={() => {
                  if (!current) setWorkspaceId(m.workspaceId);
                }}
              >
                <span className="mandates-name">{m.name}</span>
                <MandateCount count={count} />
              </button>
              {count.status === 'error' && (
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => void readCount(m.workspaceId)}>
                  {t('dashboard.mandates.retry')}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {hidden > 0 && (
        <button type="button" className="btn btn--ghost btn--sm mandates-more" onClick={() => setShowAll(true)}>
          {t('dashboard.mandates.showAll', { count: mandates.length })}
        </button>
      )}
    </nav>
  );
}

/** The per-row count: text always, a glyph never alone, and no fake zero for a denied read. */
function MandateCount({ count }: { count: Count }) {
  const t = useT();
  if (count.status === 'loading') return <span className="mandates-count mandates-count--dim">{t('dashboard.mandates.loading')}</span>;
  if (count.status === 'error') return <span className="mandates-count mandates-count--dim">{t('dashboard.mandates.error')}</span>;
  if (count.total === null) return null;
  if (count.total === 0) return <span className="mandates-count mandates-count--dim">{t('dashboard.mandates.allClear')}</span>;
  const shown = count.total > 99 ? '99+' : String(count.total);
  return <span className="mandates-count">{count.total === 1 ? t('dashboard.mandates.countOne') : t('dashboard.mandates.count', { count: shown })}</span>;
}
