/**
 * O01 small notice (owner, 15.12.2026), placed by D276 (owner, 16.12.2026, option C «Im Menü unten»): a newer TILL is
 * out, in the Studio, always in words.
 *
 * WHERE (`appearance.toast_place`, a person's choice):
 *  - `menu_foot` (the default): the foot of the menu, above its status row. The first-start question is a small card
 *    there («Nach neuen Versionen suchen?», a `?` that says what it sends, Ja and Nein); a newer version is one line
 *    «1.0.0-beta.11 verfügbar» whose click opens the version dialog (notes, format warning and how to update, in one
 *    place, `VersionDialog` in `WhatsNew.tsx`). The collapsed menu shows a ring around the status dot
 *    (`RailStatusMenu`); the phone a dot on its Menü button (`UpdateMenuMark`) and the one line in the page header.
 *  - `header`, `bottom_right`, `bottom_center`: the chip beside the page header's title row (or in a corner) and its
 *    card, as before; a full header row gives the notice its own line with its words (`SurfaceHeader`).
 *
 * WHEN. `get_update_status` is read on mount, every `UPDATE_POLL_MS` and when the window comes back into view; the
 * engine asks npm only when its answer is older than `releases.update_interval`, and only while the check is `on`.
 *
 * It only shows: nothing here updates TILL. A failed read shows nothing (no error toast); the version dialog says when
 * the last check worked.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useI18n } from '../i18n';
import { useClient } from '../lib/client-context';
import { useWorkspaceId } from '../app/workspace';
import { usePref } from '../lib/prefs';
import { onLiveChange } from '../lib/live-settings';
import { CAP, useCan } from '../lib/capabilities';
import { CopyButton } from './CopyButton';
import { FloatingCard } from './FloatingCard';
import { IconButton } from './IconButton';
import { Tooltip, TooltipOffContext } from './Tooltip';
import { CheckGlyph } from './states/glyphs';
import { AgentMarkGlyph, ChevronRightGlyph, WarnTriangleGlyph } from './icons';
import { VOCABULARY } from './icons/vocabulary';
import { useMenuFootSlot, useNoticeSlot } from './noticeSlot';
import {
  UPDATE_POLL_MS,
  openVersionDialog,
  registerUpdateReader,
  setUpdateStore,
  shouldShowNewer,
  useUpdateStore,
  type UpdateStatusView,
} from './UpdateNotice.store';
import './UpdateNotice.css';

export type { UpdateStatusView } from './UpdateNotice.store';

export type NoticePlace = 'menu_foot' | 'header' | 'bottom_right' | 'bottom_center';

/** The person's notice place; anything unknown reads as the default, the menu foot. */
export function noticePlaceOf(value: unknown): NoticePlace {
  return value === 'header' || value === 'bottom_right' || value === 'bottom_center' ? value : 'menu_foot';
}

const DownloadGlyph = VOCABULARY.download.glyph;

/** How long the «Nein» toast with Rückgängig stays (the menu editor's undo toast keeps eight seconds too). */
const UNDO_TOAST_MS = 8000;

/** True below the phone width (the rail is the drawer there), the Shell's breakpoint. */
function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(max-width: 767px)');
    const update = (): void => setNarrow(mq.matches);
    update();
    mq.addEventListener?.('change', update);
    return () => mq.removeEventListener?.('change', update);
  }, []);
  return narrow;
}

/** True while the notice writes its own answer: it reads the status itself where it needs to. */
let answering = false;

/**
 * Reads `get_update_status` for the open workspace into the shared store: on mount, every `UPDATE_POLL_MS`, and when
 * the window comes back into view. `reload(true)` is a forced check (the first-start Ja, «Jetzt suchen»).
 */
export function useUpdateStatus(): { status: UpdateStatusView | null; reload: (refresh: boolean) => Promise<void> } {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { status } = useUpdateStore();
  const { locale } = useI18n();

  const read = useCallback(
    async (refresh: boolean) => {
      if (workspaceId === null) return;
      if (refresh) setUpdateStore({ checking: true, justChecked: false });
      try {
        // The words about the records an error touches come in the Studio's language.
        const r = await client.call('get_update_status', refresh ? { workspaceId, refresh: true, locale } : { workspaceId, locale });
        if (r.body.ok) {
          const next = r.body as unknown as UpdateStatusView;
          setUpdateStore(refresh ? { status: next, justChecked: next.setting === 'on' && !next.newer } : { status: next });
        }
      } catch {
        // A failed read shows nothing; the next read tries again.
      } finally {
        if (refresh) setUpdateStore({ checking: false });
      }
    },
    [client, workspaceId, locale],
  );

  useEffect(() => {
    if (workspaceId === null) return undefined;
    setUpdateStore({ status: null });
    void read(false);
    registerUpdateReader(read);
    const timer = window.setInterval(() => void read(false), UPDATE_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void read(false);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      registerUpdateReader(null);
    };
  }, [read, workspaceId]);

  // `releases.update_check` and its interval decide what the notice says: changed anywhere else, it is read again.
  useEffect(
    () =>
      onLiveChange(({ kind, setting }) => {
        if (kind === 'settings' && !answering && (setting === undefined || setting.key.startsWith('releases.'))) void read(false);
      }),
    [read],
  );

  return { status, reload: read };
}

/** The `?` beside the question: what the check sends, in words on hover and focus. */
function SendsHint() {
  const { t } = useI18n();
  // A `?` is the one hint that keeps its words in the calm rail (owner, 21.12.2026): it exists only to say them.
  return (
    <TooltipOffContext.Provider value={false}>
      <Tooltip content={<span className="tooltip-context">{t('releases.update.sends')}</span>}>
        <button type="button" className="update-qmark" aria-label={t('releases.update.sendsName')}>
          ?
        </button>
      </Tooltip>
    </TooltipOffContext.Provider>
  );
}

/** The install kind's words for «So aktualisierst du (...)». */
function kindKey(kind: UpdateStatusView['installKind'], command: string | null): string {
  if (kind === 'npx' || kind === 'global') return `releases.update.kind.${kind}`;
  return command !== null ? 'releases.update.kind.npx' : 'releases.update.kind.other';
}

/**
 * The update card's body: the format warning, the notes link, how THIS install updates (the command with copy, and
 * the sentence for the person's agent with copy; a TILL.app or a pinned runtime gets the sentence only), then Später
 * and Diese Version überspringen. Shared by the header chip's card and the version dialog.
 */
export function UpdateCardBody({ status, onLater, onSkip, onShowAgain }: { status: UpdateStatusView; onLater: () => void; onSkip: () => void; onShowAgain?: (() => void) | undefined }) {
  const { t } = useI18n();
  const latest = status.latest ?? '';
  const sentence = t('releases.update.agentSentence', { version: latest });
  return (
    <>
      {status.formatChange !== false ? (
        <p className="update-card-warn">
          <WarnTriangleGlyph size={16} aria-hidden="true" />
          <span>{t('releases.update.formatChange')}</span>
        </p>
      ) : null}
      {status.releaseNotesUrl !== null ? (
        <div className="update-card-sec">
          <p className="update-card-h">{t('releases.update.whatsNew')}</p>
          {/* The running install cannot hold a newer version's notes (they ship with that version): one link that names it. */}
          <a className="update-card-link" href={status.releaseNotesUrl} target="_blank" rel="noopener noreferrer">{t('releases.update.notesFor', { version: latest })}</a>
        </div>
      ) : null}
      <div className="update-card-sec">
        <p className="update-card-h">{t('releases.update.howTo', { kind: t(kindKey(status.installKind, status.command)) })}</p>
        {status.command !== null ? (
          <div className="whatsnew-command update-card-row">
            <code>{status.command}</code>
            <CopyButton icon value={status.command} label={t('releases.update.copyCommand')} />
          </div>
        ) : null}
        <div className="whatsnew-command update-card-row">
          <Tooltip content={<span className="tooltip-name">{t('releases.update.agentHint')}</span>}>
            <span className="update-card-agent" tabIndex={0} aria-label={t('releases.update.agentHint')}>
              <AgentMarkGlyph size={16} aria-hidden="true" />
            </span>
          </Tooltip>
          <span className="update-card-sentence">{sentence}</span>
          <CopyButton icon value={sentence} label={t('releases.update.copyAgent')} />
        </div>
      </div>
      <div className="update-card-actions">
        <button type="button" className="btn btn--secondary btn--sm" onClick={onLater}>{t('releases.update.later')}</button>
        {status.skipped === true && onShowAgain !== undefined ? (
          <button type="button" className="btn btn--secondary btn--sm" onClick={onShowAgain}>{t('releases.update.showAgain')}</button>
        ) : (
          <button type="button" className="btn btn--secondary btn--sm" onClick={onSkip}>{t('releases.update.skip')}</button>
        )}
      </div>
    </>
  );
}

/** Später and Diese Version überspringen, shared by every place that offers them. */
export function useUpdateActions(): { later: () => void; skip: () => void; showAgain: () => void } {
  const store = useUpdateStore();
  const [, setSkipped] = usePref<string>('releases.skipped_version');
  const latest = store.status?.latest ?? null;
  const later = useCallback(() => setUpdateStore({ laterFor: latest, dialog: null }), [latest]);
  const skip = useCallback(() => {
    if (latest === null) return;
    const st = store.status;
    setUpdateStore({ laterFor: latest, dialog: null, status: st === null ? st : { ...st, skipped: true } });
    void setSkipped(latest);
  }, [latest, setSkipped, store.status]);
  const showAgain = useCallback(() => {
    const st = store.status;
    setUpdateStore({ laterFor: null, status: st === null ? st : { ...st, skipped: false } });
    void setSkipped('');
  }, [setSkipped, store.status]);
  return { later, skip, showAgain };
}

/** The phone's Menü button carries a dot while a newer version waits (its words ride the button's name). */
export function UpdateMenuMark() {
  const { t } = useI18n();
  const store = useUpdateStore();
  const ask = store.asking;
  if (!shouldShowNewer(store) && !ask) return null;
  return (
    <span className="update-menu-mark" data-testid="update-menu-mark">
      <span className="visually-hidden">{ask ? t('releases.update.ask') : t('releases.update.available', { version: store.status?.latest ?? '' })}</span>
    </span>
  );
}

/** The shell's one update notice (mounted once in `Shell.tsx`, beside `ReleaseToast`). */
export function UpdateNotice({ place: placeOverride }: { place?: NoticePlace } = {}) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { reload } = useUpdateStatus();
  const store = useUpdateStore();
  const status = store.status;
  const { later, skip } = useUpdateActions();
  const [placePref] = usePref<string>('appearance.toast_place');
  const place = placeOverride ?? noticePlaceOf(placePref);
  const slot = useNoticeSlot();
  const footSlot = useMenuFootSlot();
  const narrow = useIsNarrow();
  // The first-start question writes a setting: only a seat that may set it is asked (the engine refuses the rest).
  const mayAnswer = useCan(CAP.manageSettings);
  const [answered, setAnswered] = useState(false);
  // U3: «Nein» says what it did, with Rückgängig (the setting back to ask, so the question comes again).
  const [offToast, setOffToast] = useState(false);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const cardId = useId();
  const titleId = useId();

  const asking = status !== null && status.setting === 'ask' && mayAnswer && !answered;
  useEffect(() => {
    if (store.asking !== asking) setUpdateStore({ asking });
  }, [asking, store.asking]);

  // «TILL ist aktuell» after the person's own check stays four seconds, then the foot is quiet again.
  useEffect(() => {
    if (!store.justChecked) return undefined;
    const timer = window.setTimeout(() => setUpdateStore({ justChecked: false }), 4000);
    return () => window.clearTimeout(timer);
  }, [store.justChecked]);

  useEffect(() => {
    if (!offToast) return undefined;
    const timer = window.setTimeout(() => setOffToast(false), UNDO_TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [offToast]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) !== true && cardRef.current?.contains(target) !== true) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  if (status === null || workspaceId === null) return null;

  const answer = (value: 'on' | 'off') => {
    setAnswered(true);
    setOffToast(value === 'off');
    if (value === 'on') setUpdateStore({ checking: true });
    answering = true;
    void client
      .call('settings_set', { workspaceId, key: 'releases.update_check', value, reason: t('releases.update.ask'), idempotencyKey: `update-check-${crypto.randomUUID()}` })
      .then(
        (r) => {
          answering = false;
          if (r.body.ok && value === 'on') return reload(true);
          setUpdateStore({ checking: false });
          return undefined;
        },
        () => {
          answering = false;
          setUpdateStore({ checking: false });
        },
      );
  };

  const undoOff = () => {
    setOffToast(false);
    answering = true;
    void client
      .call('settings_set', { workspaceId, key: 'releases.update_check', value: 'ask', reason: t('releases.update.undo'), idempotencyKey: `update-check-${crypto.randomUUID()}` })
      .then(
        (r) => {
          answering = false;
          if (!r.body.ok) return undefined;
          setAnswered(false);
          return reload(false);
        },
        () => {
          answering = false;
        },
      );
  };
  const undoToast =
    offToast && typeof document !== 'undefined'
      ? createPortal(
          <div className="rail-undo-toast update-undo-toast" role="status" data-testid="update-undo-toast">
            <span>{t('releases.update.offToast')}</span>
            <button type="button" className="btn btn--secondary btn--sm" onClick={undoOff}>{t('releases.update.undo')}</button>
          </div>,
          document.body,
        )
      : null;

  const showNewer = shouldShowNewer(store);
  const latest = status.latest ?? '';

  // ---- D276: the menu foot (the default) ----
  if (place === 'menu_foot') {
    let foot: ReactNode = null;
    if (asking) {
      foot = (
        <div className="update-foot-card" role="group" aria-label={t('releases.update.ask')} data-testid="update-ask">
          <div className="update-foot-q">
            <span>{t('releases.update.ask')}</span>
            <SendsHint />
          </div>
          <div className="update-foot-two">
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => answer('on')}>{t('releases.update.yes')}</button>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => answer('off')}>{t('releases.update.no')}</button>
          </div>
        </div>
      );
    } else if (store.checking && answered) {
      foot = (
        <div className="update-foot-line" role="status">
          <span className="update-spin" aria-hidden="true" />
          <span className="update-foot-words">{t('releases.update.checking')}</span>
        </div>
      );
    } else if (showNewer) {
      foot = (
        <button type="button" className="update-foot-line update-foot-line--btn" data-testid="update-line" onClick={() => openVersionDialog('main')}>
          <DownloadGlyph size={16} aria-hidden="true" />
          <span className="update-foot-words">{t('releases.update.available', { version: latest })}</span>
          <ChevronRightGlyph size={16} aria-hidden="true" />
        </button>
      );
    } else if (store.justChecked) {
      foot = (
        <div className="update-foot-line" role="status">
          <CheckGlyph className="update-ok" size={16} />
          <span className="update-foot-words">{t('releases.update.current')}</span>
        </div>
      );
    }
    // The phone: the one line in the page header (tapping it opens the version dialog); the question waits in the menu.
    const phoneLine =
      narrow && showNewer ? (
        <button type="button" className="update-phone-line" data-testid="update-phone-line" onClick={() => openVersionDialog('main')}>
          <DownloadGlyph size={16} aria-hidden="true" />
          <span>{t('releases.update.available', { version: latest })}</span>
        </button>
      ) : null;
    return (
      <>
        {undoToast}
        {foot !== null && footSlot !== null ? createPortal(foot, footSlot) : null}
        {phoneLine !== null ? (slot !== null ? createPortal(phoneLine, slot) : <div className="update-phone-strip">{phoneLine}</div>) : null}
      </>
    );
  }

  // ---- `header`, `bottom_right`, `bottom_center`: the chip and its card (O01, D216 X1) ----
  const inSlot = (node: ReactNode) => (place === 'header' && slot !== null ? createPortal(node, slot) : node);

  if (status.setting === 'ask' || offToast) {
    if (!asking) return undoToast;
    return inSlot(
      <div className="whatsnew-toast update-ask" role="status" data-kind="ask" data-place={place} data-in-header={place === 'header' && slot !== null ? '' : undefined}>
        <span className="whatsnew-toast-title">{t('releases.update.ask')}</span>
        <SendsHint />
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => answer('on')}>{t('releases.update.yes')}</button>
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => answer('off')}>{t('releases.update.no')}</button>
      </div>,
    );
  }

  if (!showNewer) return null;

  const close = () => setOpen(false);
  return inSlot(
    <span
      ref={rootRef}
      className="whatsnew-toast update-chip"
      data-kind="update"
      data-place={place}
      data-in-header={place === 'header' && slot !== null ? '' : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          close();
        }
      }}
    >
      <IconButton
        icon="download"
        name={t('releases.update.available', { version: latest })}
        context={t('releases.update.context')}
        small
        aria-expanded={open}
        aria-controls={open ? cardId : undefined}
        data-testid="update-chip"
        onClick={() => setOpen((o) => !o)}
      />
      <FloatingCard open={open} anchorRef={rootRef} cardRef={cardRef} align="end" estimate={260} onDismiss={close} dialog id={cardId} aria-labelledby={titleId} className="update-card" data-testid="update-card">
        <p className="update-card-title" id={titleId}>{t('releases.update.available', { version: latest })}</p>
        <UpdateCardBody status={status} onLater={() => { close(); later(); }} onSkip={() => { close(); skip(); }} />
      </FloatingCard>
    </span>,
  );
}

export default UpdateNotice;
