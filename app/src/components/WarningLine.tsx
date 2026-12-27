/**
 * O01 §2d: THE WARNING LINE OVER EVERY PAGE (the owner's pick of 25.12.2026) and THE PANEL UNDER IT (his pick of
 * 26.12.2026, «TILL repairs it by itself»). A warning about the TILL that runs, shown only when the error touches this
 * company or TILL cannot tell.
 *
 * The line says what is wrong in a few words and how the repair comes: it installs itself («installiert sich heute um
 * 12:30», with «Jetzt»), it installs now (the busy sign), it waits for one click («behebt es», «Aktualisieren»), or it
 * is not out yet («Korrektur folgt»). A click opens what the person chose (`releases.warning_click`): the panel under the
 * line, over the page (the page does not move), a page of its own, or the agent sheet. A second click closes the panel.
 * While the panel is open, the line shows neither «Jetzt» nor the busy sign: the panel carries them. The cross puts the
 * line away (the sign stays at the version in the menu). After the update the line reads «Behoben mit ...», and the panel
 * opens by itself once, with what was done.
 *
 * It blocks nothing: the page below works as before. Where the line stands is the person's own choice
 * (`releases.warning_place`: `line`, `overview` or `icon`); the Shell mounts it once, above every page.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useI18n } from '../i18n';
import { usePref } from '../lib/prefs';
import { IconButton } from './IconButton';
import { AgentMarkGlyph, ChevronDownGlyph, ChevronRightGlyph, StatusSuccessGlyph, VOCABULARY, WarnTriangleGlyph } from './icons';
import { setWarningOpen, useUpdateStore } from './UpdateNotice.store';
import { InstallBusy, WarningBody, calmOpens, calmWords, useRepairActs, warningLead, warningTitle, type Calm, type Warn } from './WarningDetail';
import { shortVersion, shownMark, warningClickOf, warningPlaceOf, warningSay, type WarningClick, type WarningSay } from './warningModel';
import './UpdateNotice.css';
import './WarningLine.css';

/** The address of the warning's own page (`releases.warning_click` = `page`). */
export const WARNING_PAGE_PATH = '/version-warning';

const DownloadGlyph = VOCABULARY.download.glyph;
/** The repaired warning whose panel already opened by itself, so it opens once and not at every start. */
const OPENED_KEY = 'till.warning.opened_after';

export { calmWords, warningLead } from './WarningDetail';

/**
 * Keeps the person's two marks true, wherever the warning stands: `releases.shown_warning` holds the warning that was shown
 * as touching the company (so TILL can say «Behoben mit ...» later) and is emptied when that warning was taken back.
 */
export function useWarningSay(): { say: WarningSay; hide: () => void } {
  const { status } = useUpdateStore();
  const [readId, setRead] = usePref<string>('releases.read_warning');
  const [shown, setShown] = usePref<string>('releases.shown_warning');
  const say = warningSay(status, readId);
  const mark = say.kind === 'warn' ? shownMark(say.warning) : null;
  const takenBack =
    say.kind === 'none' && status !== null && status.setting === 'on' && status.warnings !== 'off' && (status.warningsCheckedAt ?? null) !== null && (status.warning ?? null) === null && shown.startsWith(`${status.installed} `);
  useEffect(() => {
    if (mark !== null && shown !== mark) void setShown(mark);
    else if (takenBack) void setShown('');
  }, [mark, shown, setShown, takenBack]);
  const hide = () => {
    setWarningOpen(null);
    if (say.kind === 'calm' && say.why !== 'not_here') void setShown('');
    else if (say.kind !== 'none' && say.warning !== null) void setRead(say.warning.id);
  };
  return { say, hide };
}

/** What a click on the warning does, wherever the click is (the line, the row of the version window). */
export function useWarningClick(): { click: WarningClick; open: () => void } {
  const navigate = useNavigate();
  const [clickPref] = usePref<string>('releases.warning_click');
  const { warningOpen } = useUpdateStore();
  const click = warningClickOf(clickPref);
  return {
    click,
    open: () => {
      if (click === 'page') {
        setWarningOpen(null);
        navigate(WARNING_PAGE_PATH);
      } else setWarningOpen(warningOpen === click ? null : click);
    },
  };
}

/** What the panel holds that must not stand cut in half at its lower edge. */
const WHOLE = '.warn-what, .warn-dim, .warn-took, .warn-row, .warn-row-detail dt, .warn-row-detail dd, .warn-todo, .btn, .warn-busy, .warn-h, .warn-cmd, .warn-more';
/** The least air between the last whole row and the panel's edge. */
const AIR = 6;

/**
 * The height of a panel that does not fit: the most that fits, moved up until the edge goes through no row. `rows` are the
 * rows' tops and bottoms as measured from the panel's top.
 */
export function wholeHeight(room: number, content: number, rows: ReadonlyArray<{ top: number; bottom: number }>): number {
  if (content <= room) return room;
  let cut = room;
  for (let moved = true; moved; ) {
    moved = false;
    for (const row of rows) {
      if (row.top < cut && row.bottom > cut && row.top - AIR > 0) {
        cut = row.top - AIR;
        moved = true;
      }
    }
  }
  return cut;
}

/**
 * On a phone the panel takes the whole window under the line, down to the bar at the foot: what fits is shown whole. What
 * does not fit scrolls, and at rest the edge stands between two rows. On the desktop the stylesheet's height holds.
 */
function useWholeRows(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const panel = ref.current;
    if (panel === null) return undefined;
    const fit = () => {
      if (window.matchMedia?.('(max-width: 767px)').matches !== true) {
        panel.style.maxHeight = '';
        return;
      }
      const top = panel.getBoundingClientRect().top;
      const bar = document.querySelector('.phone-bar')?.getBoundingClientRect();
      const room = (bar !== undefined && bar.height > 0 ? bar.top : window.innerHeight) - top;
      const scrolled = panel.scrollTop;
      const rows = [...panel.querySelectorAll(WHOLE)].map((row) => {
        const box = row.getBoundingClientRect();
        return { top: box.top - top + scrolled, bottom: box.bottom - top + scrolled };
      });
      panel.style.maxHeight = `${wholeHeight(room, panel.scrollHeight, rows)}px`;
    };
    fit();
    window.addEventListener('resize', fit);
    // A row or «Mehr dazu» that opens changes what the panel holds.
    const watch = typeof ResizeObserver === 'undefined' || panel.firstElementChild === null ? null : new ResizeObserver(fit);
    if (panel.firstElementChild !== null) watch?.observe(panel.firstElementChild);
    return () => {
      window.removeEventListener('resize', fit);
      watch?.disconnect();
    };
  }, [ref]);
}

/** The panel under the line: it lies over the page and moves nothing. Escape closes it. */
function Panel({ say, label }: { say: Warn | Calm; label: string }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role="listbox"], [role=dialog], [role="menu"]') !== null) return;
      setWarningOpen(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const panel = useRef<HTMLElement>(null);
  useWholeRows(panel);
  return (
    <section ref={panel} className="warn-panel" aria-label={label} data-testid="warning-panel">
      <div className="warn-panel-in">
        <WarningBody say={say} onGo={() => setWarningOpen(null)} />
      </div>
    </section>
  );
}

export function WarningLine() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const [placePref] = usePref<string>('releases.warning_place');
  const place = warningPlaceOf(placePref);
  const { say, hide } = useWarningSay();
  const { warningOpen } = useUpdateStore();
  const { click, open } = useWarningClick();
  const acts = useRepairActs();

  const onOwnPage = pathname.startsWith(WARNING_PAGE_PATH);
  // The page of its own says it all itself; the overview place shows the line only above the Übersicht.
  const hidden = say.kind === 'none' || say.read || place === 'icon' || onOwnPage || (place === 'overview' && !pathname.startsWith('/overview'));
  const doneMark = say.kind === 'calm' && calmOpens(say) ? `${say.version} ${say.installed}` : null;
  // When an install ends, the panel opens by itself in the state done: once per repaired warning.
  useEffect(() => {
    if (doneMark === null || hidden || click !== 'under') return;
    try {
      if (window.localStorage.getItem(OPENED_KEY) === doneMark) return;
      window.localStorage.setItem(OPENED_KEY, doneMark);
    } catch {
      return;
    }
    setWarningOpen('under');
  }, [doneMark, hidden, click]);
  // Another page: the panel belongs to the click that opened it, not to the next page. The agent sheet stays beside it.
  const openNow = useRef(warningOpen);
  openNow.current = warningOpen;
  const cameFrom = useRef(pathname);
  useEffect(() => {
    if (cameFrom.current === pathname) return;
    cameFrom.current = pathname;
    if (openNow.current === 'under') setWarningOpen(null);
  }, [pathname]);

  if (hidden) return null;
  const under = warningOpen === 'under' && click === 'under';

  if (say.kind === 'calm') {
    const [title, rest] = calmWords(t, say);
    const opens = calmOpens(say);
    const words = (
      <>
        <StatusSuccessGlyph className="warn-line-ok" size={16} />
        <b>{title}</b>
        <span className="warn-line-lead">{rest}</span>
      </>
    );
    return (
      <div className="warn-wrap">
        <section className="warn-line warn-line--calm" role="status" data-testid="warning-line" data-kind={say.why} data-open={under && opens ? '' : undefined}>
          {opens ? (
            <button type="button" className="warn-line-main" aria-expanded={warningOpen !== null} onClick={open} data-testid="warning-line-open">
              {words}
              {click === 'agent' ? <AgentMarkGlyph className="warn-line-go" size={16} aria-hidden="true" /> : under ? <ChevronDownGlyph className="warn-line-go" size={16} aria-hidden="true" /> : <ChevronRightGlyph className="warn-line-go" size={16} aria-hidden="true" />}
            </button>
          ) : (
            <div className="warn-line-main">{words}</div>
          )}
          <IconButton icon="close" quiet={false} name={t('releases.warning.close')} context="" placement="left" onClick={hide} data-testid="warning-line-close" small />
        </section>
        {under && opens ? <Panel say={say} label={title} /> : null}
      </div>
    );
  }

  const title = warningTitle(t, say);
  const version = say.repair === null ? '' : shortVersion(say.repair);
  return (
    <div className="warn-wrap">
      <section className="warn-line" aria-label={t('releases.warning.name')} data-testid="warning-line" data-kind="warn" data-level={say.red ? 'red' : 'amber'} data-way={say.way} data-open={under ? '' : undefined}>
        <button type="button" className="warn-line-main" aria-expanded={warningOpen !== null} onClick={open} data-testid="warning-line-open">
          <WarnTriangleGlyph className="warn-line-mark" size={16} aria-hidden="true" />
          <b>{title}</b>
          <span className="warn-line-lead">{warningLead(t, say)}</span>
          {click === 'agent' ? <AgentMarkGlyph className="warn-line-go" size={16} aria-hidden="true" /> : under ? <ChevronDownGlyph className="warn-line-go" size={16} aria-hidden="true" /> : <ChevronRightGlyph className="warn-line-go" size={16} aria-hidden="true" />}
        </button>
        {under || say.repair === null ? null : say.way === 'running' ? (
          <InstallBusy version={say.repair} />
        ) : say.way === 'planned' ? (
          acts.may ? (
            <button type="button" className="btn warn-btn warn-line-act" disabled={acts.busy} onClick={() => void acts.start()} data-testid="warning-line-now">
              {t('releases.warning.now')}
            </button>
          ) : null
        ) : click === 'agent' ? null : (
          <button type="button" className="btn warn-btn warn-line-act warn-line-act--icon" disabled={acts.busy} onClick={() => void acts.update(say)} aria-label={t('releases.warning.updateTo', { version })} data-testid="warning-line-update">
            <DownloadGlyph size={16} aria-hidden="true" />
            <span>{t('releases.warning.update')}</span>
          </button>
        )}
        <IconButton icon="close" quiet={false} name={t('releases.warning.hide')} context="" placement="left" onClick={hide} data-testid="warning-line-close" small />
      </section>
      {under ? <Panel say={say} label={title} /> : null}
    </div>
  );
}

export default WarningLine;
