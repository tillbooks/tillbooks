/**
 * O00 (D199): What's new after an update, in the Studio.
 *
 * ONE TOAST, bottom right, and only when this install has notes it has not seen ("Aktualisiert auf"): a short
 * title, the What's new button and the close glyph (DESIGN.md cognitive load, rule 7).
 *
 * The notes dialog lists versions newest first: a quiet version and date line, then per item the art tile
 * (the item's glyph on a soft brass tile, the kind as a badge and as screen-reader text), a title and one
 * sentence; an item with a Studio route ends in Öffnen. The version line in the rail menu opens the same
 * list with the recent versions.
 */
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

import { useI18n } from '../i18n';
import { useClient } from '../lib/client-context';
import { useWorkspaceId } from '../app/workspace';
import { IconButton } from './IconButton';
import { CheckGlyph } from './states/glyphs';
import { ChevronRightGlyph, ClockGlyph, StatusInactiveGlyph, TextLinesGlyph, WarnTriangleGlyph } from './icons';
import { MailGlyph } from './icons/marks';
import { usePref } from '../lib/prefs';
import { createPortal } from 'react-dom';
import { useMenuFootSlot, useNoticeSlot } from './noticeSlot';
import { Modal } from './Modal';
import { FloatingCard } from './FloatingCard';
import { useMenuButton } from '../app/useMenuButton';
import { CAP, useCan } from '../lib/capabilities';
import { VOCABULARY } from './icons/vocabulary';
import { UpdateCardBody, noticePlaceOf, useUpdateActions, type NoticePlace } from './UpdateNotice';
import { checkNow, closeVersionDialog, formatCheckedAt, rereadUpdate, useUpdateStore } from './UpdateNotice.store';
import { RELEASE_GLYPHS, RELEASE_KIND_GLYPHS, type ReleaseIconName, type ReleaseKind } from './icons/releases';
import { warningHit, warningTitle } from './WarningDetail';
import { useWarningClick } from './WarningLine';
import { VERSION_SETTINGS_PATH, errorMailUrl, warningSay } from './warningModel';
import './WhatsNew.css';

const OpenGlyph = VOCABULARY.open.glyph;

export interface NoteItemView {
  kind: ReleaseKind;
  icon: ReleaseIconName;
  title: string | { en: string; 'de-CH': string };
  body: string | { en: string; 'de-CH': string };
  go?: string | null;
}

export interface NoteEntryView {
  version: string;
  date?: string | null;
  items: NoteItemView[];
}

export interface WhatsNewState {
  version: string;
  seen: string;
  unseen: NoteEntryView[];
  recent: NoteEntryView[];
  toast: boolean;
  releasesUrl: string;
}

/** Reads `whats_new` for the open workspace and marks the notes seen. */
export function useReleases(): { notes: WhatsNewState | null; markSeen: () => void } {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { locale } = useI18n();
  const [notes, setNotes] = useState<WhatsNewState | null>(null);

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void client.call('whats_new', { workspaceId, locale }).then(
      (r) => { if (live && r.body.ok) setNotes(r.body as unknown as WhatsNewState); },
      () => undefined,
    );
    return () => { live = false; };
  }, [client, workspaceId, locale]);

  const markSeen = useCallback(() => {
    setNotes((n) => (n === null ? n : { ...n, unseen: [] }));
    if (workspaceId !== null) void client.call('whats_new_mark_seen', { workspaceId }).catch(() => undefined);
  }, [client, workspaceId]);

  return { notes, markSeen };
}

function textOf(text: NoteItemView['title'], locale: string): string {
  return typeof text === 'string' ? text : locale.startsWith('de') ? text['de-CH'] : text.en;
}

function formatDate(date: string | null | undefined, locale: string): string {
  if (date === null || date === undefined) return '';
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat(locale.startsWith('de') ? 'de-CH' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
}

/** The list of versions, newest first. `onGo` runs an item's "Show me". */
export function NotesList({ entries, releasesUrl, onGo }: { entries: NoteEntryView[]; releasesUrl?: string | undefined; onGo?: ((route: string) => void) | undefined }) {
  const { t, locale } = useI18n();
  if (entries.length === 0) return <p className="whatsnew-empty">{t('releases.notes.empty')}</p>;
  return (
    <div className="whatsnew-list" data-testid="whats-new-list">
      {entries.map((entry) => (
        <section key={entry.version} className="whatsnew-version" aria-label={entry.version === 'unreleased' ? t('releases.notes.unreleased') : entry.version}>
          <h3 className="whatsnew-version-line">
            <span className="whatsnew-version-name">{entry.version === 'unreleased' ? t('releases.notes.unreleased') : entry.version}</span>
            <span className="whatsnew-version-date">{formatDate(entry.date, locale)}</span>
          </h3>
          <ul className="whatsnew-items">
            {entry.items.map((item, i) => {
              const Art = RELEASE_GLYPHS[item.icon] ?? RELEASE_GLYPHS.sparkle;
              const Kind = RELEASE_KIND_GLYPHS[item.kind] ?? RELEASE_KIND_GLYPHS.new;
              const title = textOf(item.title, locale);
              return (
                <li key={`${entry.version}-${i}`} className="whatsnew-item">
                  <span className="whatsnew-art" aria-hidden="true">
                    <Art size={24} />
                    <span className="whatsnew-kind"><Kind size={16} /></span>
                  </span>
                  <span className="whatsnew-text">
                    <span className="whatsnew-title">
                      <span className="visually-hidden">{t(`releases.kind.${item.kind}`)}: </span>
                      {title}
                    </span>
                    <span className="whatsnew-body">{textOf(item.body, locale)}</span>
                  </span>
                  {typeof item.go === 'string' && onGo !== undefined ? (
                    <IconButton icon="open" name={t('releases.notes.show')} context={title} small onClick={() => onGo(item.go as string)} />
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {releasesUrl !== undefined ? (
        <p className="whatsnew-all">
          <a href={releasesUrl} target="_blank" rel="noopener noreferrer">{t('releases.notes.all')}</a>
        </p>
      ) : null}
    </div>
  );
}

/** The shell's one What's new toast (mounted once in `Shell.tsx`); it also hosts the one version dialog. */
export function ReleaseToast({ place: placeOverride }: { place?: NoticePlace } = {}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { notes, markSeen } = useReleases();
  const [open, setOpen] = useState(false);
  // D216 X1, D276: the notice covers nothing, ever (`appearance.toast_place`, `menu_foot` default | `header` |
  // `bottom_center` | `bottom_right`). In the menu foot it is two lines in words («<version> installiert» with its
  // Ausblenden, then Neuigkeiten); in the header a chip in the page header's slot; with no slot on screen a strip in
  // the page's flow, never over it.
  const [placePref] = usePref<string>('appearance.toast_place');
  const place = placeOverride ?? noticePlaceOf(placePref);
  const slot = useNoticeSlot();
  const footSlot = useMenuFootSlot();

  const go = (route: string) => {
    setOpen(false);
    markSeen();
    navigate(route);
  };

  const showToast = notes !== null && notes.toast && notes.unseen.length > 0 && !open;
  let toast: ReactNode = null;
  if (showToast && place === 'menu_foot') {
    toast =
      footSlot === null
        ? null
        : createPortal(
            <>
              <div className="update-foot-line" role="status" data-kind="updated">
                <CheckGlyph className="update-ok" size={16} />
                <span className="update-foot-words">{t('releases.toast.installed', { version: notes.version })}</span>
                <IconButton icon="close" context={t('releases.toast.dismiss')} small onClick={markSeen} />
              </div>
              <button type="button" className="update-foot-line update-foot-line--btn" onClick={() => setOpen(true)}>
                <NotesGlyph size={16} aria-hidden="true" />
                <span className="update-foot-words update-foot-words--plain">{t('releases.notes.title')}</span>
              </button>
            </>,
            footSlot,
          );
  } else if (showToast) {
    // D216 X1: one line that never breaks the version ("1.0.0-beta.6 installiert"), Neuigkeiten and Schliessen
    // as icons with their words on hover.
    const notice = (
      <div className="whatsnew-toast" role="status" data-kind="updated" data-place={place} data-in-header={place === 'header' && slot !== null ? '' : undefined}>
        <CheckGlyph className="whatsnew-toast-glyph" size={14} />
        <span className="whatsnew-toast-title">{t('releases.toast.installed', { version: notes.version })}</span>
        <IconButton icon="open" name={t('releases.notes.title')} context={t('releases.version', { version: notes.version })} small onClick={() => setOpen(true)} />
        <IconButton icon="close" context={t('releases.toast.dismiss')} small onClick={markSeen} />
      </div>
    );
    toast = place === 'header' && slot !== null ? createPortal(notice, slot) : notice;
  }

  return (
    <>
      {toast}
      {open && notes !== null ? (
        <Modal open onClose={() => { setOpen(false); markSeen(); }} title={t('releases.notes.title')} closeLabel={t('releases.close')}>
          <NotesList entries={notes.unseen} releasesUrl={notes.releasesUrl} onGo={go} />
        </Modal>
      ) : null}
      <VersionDialogHost />
    </>
  );
}

/** The one version dialog, opened from the status menu's «TILL <version>», the menu foot's line or the phone's line. */
export function VersionDialogHost() {
  const { dialog } = useUpdateStore();
  if (dialog === null) return null;
  return <VersionDialog onClose={closeVersionDialog} initialView={dialog} />;
}

const NotesGlyph = TextLinesGlyph;
const DownloadGlyph = VOCABULARY.download.glyph;

const INTERVALS = ['daily', '6h', 'weekly'] as const;
const PLACES: readonly NoticePlace[] = ['menu_foot', 'header', 'bottom_right', 'bottom_center'];

/**
 * D276: the version dialog's cog. Its menu opens BELOW it: the search switch, Wie oft, Hinweis zeigen, Alle
 * Einstellungen. The two workspace settings need the right to change settings; the place is the person's own.
 */
function VersionSettingsMenu() {
  const { t } = useI18n();
  const client = useClient();
  const navigate = useNavigate();
  const workspaceId = useWorkspaceId();
  const { status } = useUpdateStore();
  const mayManage = useCan(CAP.manageSettings);
  const [placePref, setPlace] = usePref<string>('appearance.toast_place');
  const place = noticePlaceOf(placePref);
  const on = status?.setting === 'on';
  const interval = status?.interval ?? 'daily';
  const menuId = useId();
  const triggerId = useId();

  const write = (key: string, value: string) => {
    if (workspaceId === null) return;
    void client
      .call('settings_set', { workspaceId, key, value, reason: t('releases.update.settings'), idempotencyKey: `${key}-${crypto.randomUUID()}` })
      .then((r) => { if (r.body.ok) void rereadUpdate(); }, () => undefined);
  };

  type Item = { key: string; label: string; role: 'menuitem' | 'menuitemradio' | 'menuitemcheckbox'; checked?: boolean; disabled?: boolean; onSelect: () => void; group?: string };
  const items: Item[] = [
    { key: 'search', label: t('releases.update.ask').replace(/\?$/, ''), role: 'menuitemcheckbox', checked: on, disabled: !mayManage, onSelect: () => write('releases.update_check', on ? 'off' : 'on') },
    ...INTERVALS.map((v, i): Item => ({ key: `interval:${v}`, label: t(`releases.update.interval.${v}`), role: 'menuitemradio', checked: interval === v, disabled: !mayManage || !on, onSelect: () => write('releases.update_interval', v), ...(i === 0 ? { group: t('releases.update.howOften') } : {}) })),
    ...PLACES.map((v, i): Item => ({ key: `place:${v}`, label: t(`releases.update.place.${v}`), role: 'menuitemradio', checked: place === v, onSelect: () => void setPlace(v), ...(i === 0 ? { group: t('releases.update.placeGroup') } : {}) })),
    // The pick of 26.12.2026: Einstellungen › Versionen, the screen with the three rows about repairs and warnings.
    { key: 'versions', label: t('releases.warning.settings.title'), role: 'menuitem', onSelect: () => { closeVersionDialog(); navigate(VERSION_SETTINGS_PATH); }, group: '' },
    { key: 'all', label: t('releases.update.allSettings'), role: 'menuitem', onSelect: () => { closeVersionDialog(); navigate('/settings?focus=releases.update_check'); } },
  ];
  const menu = useMenuButton(items.length);
  // IconButton takes no ref: the menu's focus return finds the cog inside its own root.
  useEffect(() => {
    menu.triggerRef.current = menu.rootRef.current?.querySelector('button') ?? null;
  });

  return (
    <div className="update-gear" ref={menu.rootRef}>
      <IconButton
        icon="settings"
        name={t('releases.update.settings')}
        context=""
        id={triggerId}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        aria-controls={menu.open ? menuId : undefined}
        onClick={menu.onTriggerClick}
        onKeyDown={menu.onTriggerKeyDown}
        data-testid="version-settings"
      />
      <FloatingCard open={menu.open} anchorRef={menu.rootRef} cardRef={menu.popRef} align="end" estimate={360} onDismiss={menu.closeQuietly} className="ws-switcher-pop update-gear-pop">
        <div className="ws-switcher-menu" id={menuId} role="menu" aria-labelledby={triggerId} onKeyDown={menu.onMenuKeyDown}>
          {items.map((item, index) => (
            <div key={item.key} className="update-gear-entry">
              {item.group !== undefined ? <div role="separator" className="ws-switcher-sep" /> : null}
              {item.group !== undefined && item.group !== '' ? <p className="update-gear-h" aria-hidden="true">{item.group}</p> : null}
              <button
                type="button"
                role={item.role}
                className="ws-switcher-item ws-switcher-item--single update-gear-item"
                aria-checked={item.role === 'menuitem' ? undefined : item.checked === true}
                aria-disabled={item.disabled === true ? true : undefined}
                aria-label={item.group !== undefined && item.group !== '' ? `${item.group}: ${item.label}` : undefined}
                onClick={() => {
                  if (item.disabled === true) return;
                  if (item.key === 'all' || item.key === 'versions') menu.closeQuietly();
                  item.onSelect();
                }}
                {...menu.itemProps(index)}
              >
                <span className="update-gear-tick" aria-hidden="true">{item.role === 'menuitemradio' && item.checked === true ? '\u2713' : ''}</span>
                <span className="ws-switcher-item-name">{item.label}</span>
                {item.role === 'menuitemcheckbox' ? <span className="update-switch" data-on={item.checked === true ? '' : undefined} aria-hidden="true" /> : null}
              </button>
            </div>
          ))}
        </div>
      </FloatingCard>
    </div>
  );
}

/** The status line of the version dialog: what TILL knows, in words, and when it last looked. */
function VersionStatusLine() {
  const { t, locale } = useI18n();
  const { status, checking } = useUpdateStore();
  const on = status?.setting === 'on';
  let glyph: ReactNode;
  let words: string;
  if (checking) {
    glyph = <span className="update-spin" aria-hidden="true" />;
    words = t('releases.update.checkingLong');
  } else if (!on) {
    glyph = <StatusInactiveGlyph size={16} aria-hidden="true" />;
    words = t('releases.update.statusOff');
  } else if (status?.lastCheckFailed === true) {
    glyph = <ClockGlyph size={16} aria-hidden="true" />;
    words = status.checkedAt === null ? t('releases.update.statusOfflineNever') : t('releases.update.statusOffline', { time: formatCheckedAt(status.checkedAt, locale) });
  } else if (status?.newer === true && status.latest !== null) {
    glyph = <DownloadGlyph size={16} aria-hidden="true" />;
    words = t('releases.update.statusNew', { version: status.latest, time: formatCheckedAt(status.checkedAt, locale) });
  } else if (status?.checkedAt !== null && status?.checkedAt !== undefined) {
    glyph = <CheckGlyph className="update-ok" size={16} />;
    words = t('releases.update.statusCurrent', { time: formatCheckedAt(status.checkedAt, locale) });
  } else {
    glyph = <ClockGlyph size={16} aria-hidden="true" />;
    words = t('releases.update.statusNever');
  }
  return (
    <div className="version-status" role="status" data-testid="version-status">
      {glyph}
      <span className="version-status-words">{words}</span>
      <button type="button" className="btn btn--secondary btn--sm" disabled={!on || checking} onClick={() => void checkNow()}>
        {t('releases.update.checkNow')}
      </button>
    </div>
  );
}

/**
 * The version dialog (D276), opened from the status menu's «TILL <version>», the menu foot's line «<version>
 * verfügbar» or the phone's line: what runs, whether a newer version is out and when TILL last looked («Jetzt suchen»),
 * then the update card when one is out (notes, format warning, how THIS install updates, Später, Überspringen), then
 * the notes of the running version and all versions. Its cog holds the search, how often and where the notice shows.
 */
export function VersionDialog({ onClose, initialView = 'main' }: { onClose: () => void; initialView?: 'main' | 'notes' }) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const { notes } = useReleases();
  const store = useUpdateStore();
  const { later, skip, showAgain } = useUpdateActions();
  const [view, setView] = useState<'main' | 'notes'>(initialView);
  const running = notes?.version ?? (typeof __TILL_VERSION__ === 'string' ? __TILL_VERSION__ : '');
  const status = store.status;
  const showCard = status !== null && status.setting === 'on' && status.newer && status.latest !== null && !store.checking && status.lastCheckFailed !== true;
  const current = notes?.recent.find((e) => e.version === running);
  const [readId] = usePref<string>('releases.read_warning');
  // The known error stays here after the line was put away: «Ausblenden, bleibt bei der Version im Menü».
  const said = warningSay(status, readId);
  const known = said.kind === 'warn' ? said : null;
  // The row opens what a click on the line opens (the panel, the page of its own or the agent sheet).
  const { click, open: openWarning } = useWarningClick();
  const { warningOpen } = store;

  if (view === 'notes') {
    return (
      <Modal open onClose={onClose} title={t('releases.version', { version: running })} closeLabel={t('releases.close')} plainHead>
        <NotesList entries={current !== undefined ? [current] : (notes?.recent ?? [])} releasesUrl={notes?.releasesUrl} onGo={(route) => { onClose(); navigate(route); }} />
      </Modal>
    );
  }
  return (
    <Modal open onClose={onClose} title={t('releases.version', { version: running })} closeLabel={t('releases.close')} headActions={<VersionSettingsMenu />} plainHead>
      <div className="version-dialog" data-testid="version-dialog">
        <VersionStatusLine />
        {showCard ? (
          <div className="version-card" data-testid="version-card">
            <UpdateCardBody
              status={status}
              onLater={() => { later(); onClose(); }}
              onSkip={() => { skip(); onClose(); }}
              onShowAgain={showAgain}
            />
          </div>
        ) : null}
        {known !== null ? (
          <button type="button" className="version-row" data-testid="version-warning" onClick={() => { onClose(); if (warningOpen !== click) openWarning(); }}>
            <WarnTriangleGlyph className="warn-mark" data-level={known.red ? 'red' : 'amber'} size={16} aria-hidden="true" />
            <span>{t('releases.warning.row', { title: warningTitle(t, known), words: warningHit(t, known) })}</span>
            <ChevronRightGlyph size={16} aria-hidden="true" />
          </button>
        ) : null}
        {status !== null && status.setting !== 'on' ? <p className="version-nowarn">{t('releases.warning.searchOff')}</p> : null}
        {/* F4 (owner's pick, 25.12.2026: the form opens from the version window). The row opens the website in the browser;
            TILL sends nothing itself, and nothing of the book is in the address. */}
        <a className="version-row" href={errorMailUrl(locale)} target="_blank" rel="noopener noreferrer" data-testid="version-error-mail">
          <MailGlyph size={20} aria-hidden="true" />
          <span>{t('releases.warning.mailRow')}</span>
          <OpenGlyph size={16} aria-hidden="true" />
        </a>
        <div className="version-links">
          <button type="button" className="version-link" onClick={() => setView('notes')}>{t('releases.update.notesIn', { version: running })}</button>
          {notes?.releasesUrl !== undefined ? (
            <a className="version-link" href={notes.releasesUrl} target="_blank" rel="noopener noreferrer">{t('releases.notes.all')}</a>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
