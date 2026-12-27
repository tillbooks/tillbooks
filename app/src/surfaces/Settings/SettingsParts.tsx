/**
 * The pieces both settings pages share (D202's page with its areas, and D260's page by topic): the row of a workspace
 * setting with its Änderungen, the page link row, the writes with their toast and Rückgängig, the empty search, the
 * person mark. Moved out of `Settings.tsx` unchanged where D260 did not ask for more; D260 adds to the rows the copy
 * link (`?focus=` deep link), the mark column (`settings.scope_mark` on every person row) and the marked words of a
 * search.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { formatDate, useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCapabilities } from '../../lib/capabilities';
import {
  MINE_AREA,
  MINE_LABEL,
  plainDescription,
  reloadSettingsCatalog,
  searchSettings,
  textOf,
  valueWords,
  type Locale,
  type SettingEntryView,
  type SettingValue,
  type SettingsAreaEntry,
  type SettingsCatalog,
  type SettingsIndexEntry,
} from '../../lib/settings-index';
import { SettingColumns, SettingGroup, SettingRow } from '../../components/SettingRow';
import { usePref, type PrefView } from '../../lib/prefs';
import { useKeyboardOptional } from '../../app/keyboard';
import { IconButton } from '../../components/IconButton';
import { Tooltip } from '../../components/Tooltip';
import { refusalText } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { ChevronRightGlyph } from '../../components/icons';
import { SURFACE_CATALOG, type NavIconName } from '../../app/nav';
import { NavIcon } from '../../app/nav-icons';
import { useSeatNames } from '../../app/useSeatNames';
import { PrefRow } from '../MySettings/MySettings';
import { SettingControl } from './SettingControl';
import { numberRangeExtras, type NumberRange } from './NumberRanges';
import { PaymentDials } from './PaymentDials';
import { ContactTemplateName, DEFAULT_CONTACT_TEMPLATE_SETTING } from './DefaultContactTemplate';
import { ITEM_NUMBER_RANGES_SETTING, itemNumberRangeWords } from './ItemNumberRanges';
import { SOD_RULES_KEY, pairWords, pairsOf } from './SodPairs';
import { ApiTokens } from './ApiTokens';
import { RateCards } from '../Time/RateCards';
import { bookDayOf } from '../../lib/bookDay';

export const TOAST_MS = 8000;

/**
 * The controls a hit or a deep link focuses: the row's control, never its label and never the reset or history
 * glyphs that sit beside it in the same column (D214 rules).
 */
export const CONTROL = [
  '.setting-row-control > button:not(:disabled)',
  '.setting-row-control > input:not(:disabled)',
  '.setting-row-control > :not(.setting-row-tools) button:not(:disabled)',
  '.setting-row-control > :not(.setting-row-tools) input:not(:disabled)',
].join(', ');

let keySeq = 0;
export const newKey = () => `settings-${Date.now().toString(36)}-${(keySeq += 1)}`;

/** One change as `settings_history` answers it. */
interface ChangeView {
  id: string;
  key: string;
  kind: 'set' | 'reset';
  oldValue: SettingValue | null;
  newValue: SettingValue | null;
  actor: string;
  seat: string | null;
  via: string | null;
  approvedBy: string | null;
  proposedBy: string | null;
  at: string;
}

export interface Toast {
  label: string;
  undo: (() => void) | null;
  /** The toast's own words instead of "Gespeichert: <label>" (a group back to its defaults, a copied link). */
  text?: string;
}

/** `reason`: the audited reason a rule asked for (`reason_required`, e.g. a start number after a migration). */
export type Write = (s: SettingEntryView, next: SettingValue | null, isUndo?: boolean, reason?: string) => Promise<void>;

/** Saving on change: the value in flight, the refusals per row, the toast with Rückgängig. */
/** `onStored` hears every change that was stored, the Rückgängig of the toast included. */
export function useSettingWrites(workspaceId: string | null, locale: Locale, onStored?: () => void) {
  const client = useClient();
  const [pending, setPending] = useState<Record<string, SettingValue>>({});
  const [errors, setErrors] = useState<Record<string, Err>>({});
  const [toast, setToast] = useState<Toast | null>(null);
  // The value a row last tried to save (null for a reset), so a `reason_required` answer is retried with its reason.
  const [attempted, setAttempted] = useState<Record<string, SettingValue | null>>({});

  useEffect(() => {
    setPending({});
    setErrors({});
    setAttempted({});
    setToast(null);
  }, [workspaceId]);
  useEffect(() => {
    if (toast === null) return;
    const id = window.setTimeout(() => setToast(null), TOAST_MS);
    return () => window.clearTimeout(id);
  }, [toast]);

  const heard = useRef(onStored);
  heard.current = onStored;
  const write: Write = useCallback(
    async (s, next, isUndo = false, reason) => {
      if (workspaceId === null) return;
      const before = { overridden: s.overridden, value: s.value };
      setAttempted((a) => ({ ...a, [s.key]: next }));
      setPending((p) => ({ ...p, [s.key]: next ?? s.default }));
      setErrors((e) => {
        const { [s.key]: _drop, ...rest } = e;
        return rest;
      });
      const why = reason !== undefined && reason.trim() !== '' ? { reason: reason.trim() } : {};
      const { body } =
        next === null
          ? await client.call('settings_reset', { workspaceId, key: s.key, idempotencyKey: newKey(), ...why })
          : await client.call('settings_set', { workspaceId, key: s.key, value: next, idempotencyKey: newKey(), ...why });
      setPending((p) => {
        const { [s.key]: _drop, ...rest } = p;
        return rest;
      });
      if (isErr(body)) {
        setErrors((e) => ({ ...e, [s.key]: body }));
        return;
      }
      reloadSettingsCatalog();
      heard.current?.();
      setToast({
        label: textOf(s.presentation.label, locale),
        undo: isUndo ? null : () => void write({ ...s, overridden: true }, before.overridden ? before.value : null, true),
      });
    },
    [client, workspaceId, locale],
  );
  return { pending, errors, toast, setToast, write, attempted };
}

/** D216 W1 (D212 phase A): an empty search is no dead end: the whole Studio's search, or the agent, on the same words. */
export function NoMatch({ query, text }: { query: string; text?: string }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const keyboard = useKeyboardOptional();
  return (
    <div className="settings-none-block">
      <p className="settings-none">{text ?? t('settingsHub.search.none', { query })}</p>
      <div className="settings-none-acts">
        {/* Fix round: two bordered buttons, each with its glyph. */}
        <button type="button" className="btn btn--secondary btn--sm settings-none-act" onClick={() => navigate(`/search?q=${encodeURIComponent(query)}`)}>
          <NavIcon name="search" size={16} />
          {t('settingsHub.search.wholeStudio')}
        </button>
        <button type="button" className="btn btn--secondary btn--sm settings-none-act" onClick={() => keyboard?.openPalette(query)} disabled={keyboard === null}>
          <NavIcon name="agent" size={16} />
          {text === undefined ? t('settingsHub.search.askAgent') : t('settingsHub.search.askTheAgent')}
        </button>
      </div>
    </div>
  );
}

/** D220 point 4: a person glyph before the group of the person's own settings, its words on hover and focus. */
export function MineMark({ title }: { title: string }) {
  const { t, locale } = useI18n();
  const words = `${textOf(MINE_LABEL, locale as Locale)}: ${t('settingsHub.mineOnly')}`;
  return (
    <span className="settings-mine">
      <Tooltip content={words} align="start">
        <span className="settings-mine-mark" tabIndex={0} aria-label={words}>
          <NavIcon name="self" size={16} />
        </span>
      </Tooltip>
      {title}
    </span>
  );
}

/** Pages under another page's route, which stand in no menu and so not in its catalog. */
const OWN_ICONS: Readonly<Record<string, NavIconName>> = { '/operations/backups': 'captureInbox' };

/** The glyph a page wears in the menu and the palette, found by its route. */
export function pageIcon(route: string): NavIconName | null {
  return SURFACE_CATALOG.find((s) => s.path === route)?.icon ?? OWN_ICONS[route] ?? null;
}

/**
 * A settings page of the area: the word itself is the link, the whole row its target (D214 rules, the owner's
 * "1990s button" finding S2). Its own glyph stands in the mark column and an arrow closes the row, so it reads as a
 * way to another page and never as a setting without a control. Never a button, and no hover tint.
 */
export function PageRow({ label, id, route, why }: { label: ReactNode; id: string; route: string; why?: ReactNode }) {
  const icon = pageIcon(route);
  return (
    <SettingRow
      label={
        <>
          <Link className="settings-page-link" to={route}>
            {label}
          </Link>
          {why !== undefined && <span className="settings-page-why">{why}</span>}
        </>
      }
      dataKey={`page:${id}`}
      lead={icon === null ? null : <NavIcon name={icon} size={16} />}
    >
      <span className="settings-page-arrow" aria-hidden="true">
        <ChevronRightGlyph size={16} />
      </span>
    </SettingRow>
  );
}

export function Row({
  setting: s,
  areas,
  workspaceId,
  locale,
  value,
  error,
  range,
  onChange,
  onReset,
  onReason,
  lead,
  marked,
  onCopyLink,
}: {
  setting: SettingEntryView;
  areas: readonly SettingsAreaEntry[];
  workspaceId: string;
  locale: Locale;
  value: SettingValue;
  error: Err | null;
  /** A10 US-A10.15: the series a start-number row sets, from `list_number_ranges`. */
  range?: NumberRange | undefined;
  onChange: (next: SettingValue) => void;
  onReset: () => void;
  /** Retry the refused change with the reason its rule asked for (`reason_required`). */
  onReason: (reason: string) => void;
  /** D260: the mark column before the name (the person sign; empty on a workspace row so the names align). */
  lead?: ReactNode;
  /** D260: the name with the searched words marked, in place of the plain name. */
  marked?: (text: string) => ReactNode;
  /** D260: copy a link to this setting (the `?focus=` deep link), a row tool on hover. */
  onCopyLink?: () => void;
}) {
  const { t } = useI18n();
  const { can } = useCapabilities();
  const labelId = useId();
  const [historyOpen, setHistoryOpen] = useState(false);
  // A fixed row (`hostBackupEntry`) shows a value no verb changes: no reset, no history, the control held.
  const fixed = s.fixed === true;
  const allowed = !fixed && can(s.owningCapability);
  const label = textOf(s.presentation.label, locale);
  // The pairs' registry text explains the stored text to an agent (commas, ids); a person picks names here.
  const description = s.key === SOD_RULES_KEY ? t('settingsHub.pairs.tip') : plainDescription(s, locale);
  // A41 ask-first, unanswered: the row's dot in the warn ink and these words first on the label's tip; the
  // answer is the row's own "Vorschlag übernehmen" (or any pick in the control), never a line under the row.
  const open = s.askFirst && !s.answered;
  const question = open ? t('settingsHub.question', { value: valueWords(s, s.default, locale, areas) }) : '';
  const numbers = numberRangeExtras(range, value, t, !allowed, onChange);
  const tip =
    description === '' && !s.humanOnly && !open && numbers.tip === null ? undefined : (
      <>
        {open && <span className="settings-tip-line">{question}</span>}
        {numbers.tip}
        {description !== '' && <span className="settings-tip-line">{description}</span>}
        {s.humanOnly && <span className="settings-tip-line">{t('settingsHub.humanOnly')}</span>}
      </>
    );
  return (
    <SettingRow
      label={marked === undefined ? label : marked(label)}
      labelId={labelId}
      dataKey={s.key}
      {...(lead !== undefined ? { lead } : {})}
      {...(tip !== undefined ? { description: tip } : {})}
      changed={s.overridden}
      open={open}
      reset={allowed && (s.overridden || s.stale === true) ? { defaultLabel: s.key === ITEM_NUMBER_RANGES_SETTING ? itemNumberRangeWords(s.default, t) : s.key === DEFAULT_CONTACT_TEMPLATE_SETTING ? t('settingsHub.contactTemplates.none') : valueWords(s, s.default, locale, areas), onReset } : undefined}
      tools={
        <>
          {open && allowed && (
            <IconButton icon="done" small name={t('settingsHub.accept')} context={question} onClick={() => onChange(s.default)} />
          )}
          {numbers.tools}
          {onCopyLink !== undefined && <CopyLink context={label} onCopy={onCopyLink} />}
          {!fixed && <IconButton icon="history" small name={t('settingsHub.history.name')} context={label} aria-expanded={historyOpen} onClick={() => setHistoryOpen((o) => !o)} />}
        </>
      }
      mark={
        allowed ? undefined : (
          <Tooltip content={t(fixed ? 'settingsHub.lock.fixed' : 'settingsHub.lock.noRight')}>
            <span className="settings-lock" tabIndex={0} aria-label={t(fixed ? 'settingsHub.lock.fixed' : 'settingsHub.lock.noRight')}>
              <LockGlyph size={14} />
            </span>
          </Tooltip>
        )
      }
      status={
        <>
          {error !== null && (
            <p className="status-line status-error" role="alert">
              {refusalText(t, error, { own: 'settingsHub.refusal', params: refusalParams(error), ...(s.key === STOCK_ACCOUNT_SETTING ? { keys: { reason_required: 'settingsHub.refusal.stock_account_reason' } } : {}) })}
            </p>
          )}
          {error !== null && error.error === 'reason_required' && allowed && <ReasonField context={label} onSubmit={onReason} />}
          {historyOpen && <History setting={s} areas={areas} workspaceId={workspaceId} locale={locale} />}
        </>
      }
    >
      <SettingControl setting={s} value={value} areas={areas} labelId={labelId} disabled={!allowed} locale={locale} onChange={(next) => (s.key === DEFAULT_CONTACT_TEMPLATE_SETTING && next === '' ? onReset() : onChange(next))} />
    </SettingRow>
  );
}

/** Moving the stock account can cost the book its valuation, so its `reason_required` says that first. */
const STOCK_ACCOUNT_SETTING = 'inventory.control_account';

/** The refusal's own words for its message placeholders (`{minimum}`, `{highestNumber}`, `{display}`, ...). */
function refusalParams(error: Err): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(error)) {
    if (typeof v === 'string' || typeof v === 'number') params[k] = String(v);
  }
  return params;
}

/**
 * A rule asked for a reason (`reason_required`): one text field on the row's status line and a check that saves
 * the same change again with it. The reason lands in the row's Änderungen (D172, an audited override).
 */
function ReasonField({ context, onSubmit }: { context: string; onSubmit: (reason: string) => void }) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  const ready = reason.trim() !== '';
  return (
    <form
      className="settings-reason"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onSubmit(reason);
      }}
    >
      <input
        className="field settings-text"
        value={reason}
        aria-label={t('settingsHub.reason.label')}
        placeholder={t('settingsHub.reason.label')}
        onChange={(e) => setReason(e.target.value)}
      />
      <IconButton icon="done" small type="submit" name={t('settingsHub.reason.save')} context={context} disabled={!ready} />
    </form>
  );
}

// --- the row's Änderungen -----------------------------------------------------------------------------

type NameOf = (id: string) => string;

function who(c: ChangeView, t: (key: string, p?: Record<string, string>) => string, nameOf: NameOf): string {
  if (c.via === 'vorschlag') return t('settingsHub.history.viaProposal', { person: seatName(c.approvedBy ?? c.actor, t, nameOf) });
  if (c.via === 'standing') return t('settingsHub.history.viaStanding');
  // Re-check L3: a plugin's change says a plugin made it, under whose installation (the plugin runs as them).
  if (c.seat === 'plugin') return t('settingsHub.history.plugin', { person: seatName(c.actor, t, nameOf) });
  if (c.seat === 'agent') return t('settingsHub.history.agent');
  return seatName(c.actor, t, nameOf);
}

/** Critic L4: a person by the name the roster knows (`useSeatNames`), never the raw member id. */
function seatName(actor: string, t: (key: string) => string, nameOf: NameOf): string {
  if (actor === 'studio') return t('settingsHub.history.you');
  if (actor === 'agent') return t('settingsHub.history.agent');
  return nameOf(actor);
}

/** The roster's names for the history lines. */
function useNameOf(): NameOf {
  const names = useSeatNames();
  return (id: string) => names(id).label;
}

/** The day of a change in the person's own date format (`appearance.date_format`, D195), like every date. */
function when(at: string): string {
  if (Number.isNaN(Date.parse(at))) return at;
  return formatDate(bookDayOf(at)); // the book's day of the change (engine-book-day EBD-7)
}

/** The row's Änderungen: who, from what, to what, when, how. */
export function History({ setting: s, areas, workspaceId, locale }: { setting: SettingEntryView; areas: readonly SettingsAreaEntry[]; workspaceId: string; locale: Locale }) {
  const { t } = useI18n();
  const client = useClient();
  const nameOf = useNameOf();
  const [changes, setChanges] = useState<ChangeView[] | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const { body } = await client.call('settings_history', { workspaceId, key: s.key, limit: 10 });
      if (live) setChanges(isErr(body) ? [] : ((body as { changes?: ChangeView[] }).changes ?? []));
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, s.key, s.value]);
  if (changes === null) return null;
  if (changes.length === 0) return <p className="settings-history-empty">{t('settingsHub.history.none')}</p>;
  const words = (v: SettingValue | null) => {
    if (s.key === ITEM_NUMBER_RANGES_SETTING) return itemNumberRangeWords(v ?? s.default, t);
    if (s.key === DEFAULT_CONTACT_TEMPLATE_SETTING) return <ContactTemplateName id={String(v ?? '')} />;
    if (s.key === SOD_RULES_KEY && pairsOf(v ?? s.default).length > 0) return pairsOf(v ?? s.default).map((pair) => pairWords(locale, t, pair)).join('; ');
    return valueWords(s, v ?? s.default, locale, areas);
  };
  return (
    <ul className="settings-history" aria-label={t('settingsHub.history.name')}>
      {changes.map((c) => (
        <li key={c.id}>
          <span className="t-num">{when(c.at)}</span> {words(c.oldValue)} → {c.kind === 'reset' ? t('settingsHub.history.default') : words(c.newValue)} · {who(c, t, nameOf)}
        </li>
      ))}
    </ul>
  );
}

/** D260 point 4 (VS Code's "copy setting ID"): a link to one setting, its words on hover. */
export function CopyLink({ context, onCopy }: { context: string; onCopy: () => void }) {
  const { t } = useI18n();
  return <IconButton icon="copy" small name={t('settingsHub.copyLink')} context={context} onClick={onCopy} />;
}

/** Put `text` on the clipboard; true when the browser took it. */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || navigator.clipboard === undefined) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * `/settings` opens on the first area that holds a setting (D214 rules, the audit's S1: Firma holds only two
 * page links and was a dead end), or on the first area when none does.
 */
export function firstArea(catalog: SettingsCatalog): SettingsAreaEntry | null {
  return catalog.areas.find((a) => catalog.settings.some((s) => s.section === a.id)) ?? catalog.areas[0] ?? null;
}


/**
 * Every matching setting, preference and page, under its area's name, best area first (D216 W1: the person's
 * preferences under Meine Einstellungen). Nothing found offers the whole Studio's search and the agent.
 */
export function SearchResults({
  catalog,
  prefs,
  index,
  query,
  rows,
  typos,
  layout,
}: {
  catalog: SettingsCatalog | null;
  prefs: readonly PrefView[];
  index: readonly SettingsIndexEntry[];
  query: string;
  rows: (list: readonly SettingEntryView[]) => ReactNode;
  typos: boolean;
  layout: string;
}) {
  const { t, locale } = useI18n();
  // D220 point 4: the person's own rows beside the workspace's carry a mark on their group (`settings.scope_mark`).
  const [scopeMark] = usePref<string>('settings.scope_mark');
  const hits = searchSettings(index, query, { typos });
  if (hits.length === 0) return <NoMatch query={query.trim()} />;
  const groups: { id: string; title: string; entries: SettingsIndexEntry[] }[] = [];
  for (const { entry } of hits) {
    const id = entry.scope === 'person' ? `${MINE_AREA}:${entry.subgroup}` : entry.area;
    const title = entry.scope === 'person' && scopeMark === 'word' ? `${entry.areaLabel} · ${entry.subgroup}` : entry.scope === 'person' ? entry.subgroup : entry.areaLabel;
    const g = groups.find((x) => x.id === id);
    if (g === undefined) groups.push({ id, title, entries: [entry] });
    else g.entries.push(entry);
  }
  const columns = groups.map((g) => {
    const area = catalog?.areas.find((a) => a.id === g.id);
    const settings = g.entries.flatMap((e) => (e.kind === 'setting' && e.scope !== 'person' ? (catalog?.settings ?? []).filter((s) => s.key === e.id) : []));
    const mineRows = g.entries.flatMap((e) => (e.scope === 'person' ? prefs.filter((p) => p.key === e.id) : []));
    const pages = g.entries.flatMap((e) => (e.kind === 'page' && area !== undefined ? area.pages.filter((p) => p.id === e.id) : []));
    return {
      key: g.id,
      rows: settings.length + mineRows.length + pages.length,
      node: (
        <SettingGroup title={g.id.startsWith(`${MINE_AREA}:`) && scopeMark === 'icon' ? <MineMark title={g.title} /> : g.title} dataKey={g.id}>
          {rows(settings)}
          {mineRows.map((p) => (
            <PrefRow key={p.key} pref={p} />
          ))}
          {pages.map((p) => (
            <PageRow key={p.id} label={textOf(p.label, locale as Locale)} id={p.id} route={p.route} />
          ))}
        </SettingGroup>
      ),
    };
  });
  return (
    <div className="settings-groups" role="region" aria-label={t('settingsHub.search.results')}>
      <SettingColumns groups={columns} layout={layout} />
    </div>
  );
}



/**
 * D220 (judge, 21.11.2026): a page of Meine Einstellungen whose name is also a workspace area ("Bank") is called
 * "Seite Bank" in the docked column and the title, so two entries never say the same word.
 */
export function subName(label: { en: string; 'de-CH': string }, catalog: SettingsCatalog | null, locale: Locale): string {
  const name = textOf(label, locale);
  const clash = (catalog?.areas ?? []).some((a) => textOf(a.label, locale) === name);
  return clash ? (locale === 'en' ? `${name} page` : `Seite ${name}`) : name;
}

/** True below 768px, where the Studio's menu is a drawer (false in jsdom without matchMedia). */
export function useNarrow(): boolean {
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


// --- the chosen area ----------------------------------------------------------------------------------

export function AreaRows({
  catalog,
  area,
  locale,
  rows,
  layout,
}: {
  catalog: SettingsCatalog;
  area: SettingsAreaEntry;
  locale: Locale;
  rows: (list: readonly SettingEntryView[]) => ReactNode;
  layout: string;
}) {
  const { t } = useI18n();
  const groups: { label: string; rows: SettingEntryView[] }[] = [];
  for (const s of catalog.settings.filter((x) => x.section === area.id)) {
    const label = textOf(s.presentation.subgroup, locale);
    const g = groups.find((x) => x.label === label);
    if (g === undefined) groups.push({ label, rows: [s] });
    else g.rows.push(s);
  }
  // D216 E1: the groups in the settings columns, the pages of the area as their last group.
  const columns = groups.map((g) => ({
    key: g.label,
    rows: g.rows.length,
    node: <SettingGroup title={g.label}>{rows(g.rows)}</SettingGroup>,
  }));
  // US-A21.6 and US-A14.12: the QR auto-apply dial and the write-off threshold, settings of their own verbs.
  if (area.id === 'bank') {
    columns.push({ key: '__payment_dials', rows: 2, node: <PaymentDials /> });
  }
  // D264: the person's own API tokens, served instances only (the block renders nothing locally).
  if (area.id === 'agent') {
    columns.push({ key: '__api_tokens', rows: 2, node: <ApiTokens /> });
  }
  // UI pass 25.11.2026 (Projekte und Zeit, pick A): the Tarife moved off the Zeit page to the Zeit settings (T20).
  if (area.id === 'verkauf') {
    columns.push({ key: '__time_rates', rows: 4, node: <RateCards /> });
  }
  if (area.pages.length > 0) {
    columns.push({
      key: '__pages',
      rows: area.pages.length,
      node: (
        <SettingGroup title={t('settingsHub.pages')}>
          {area.pages.map((p) => (
            <PageRow key={p.id} label={textOf(p.label, locale)} id={p.id} route={p.route} />
          ))}
        </SettingGroup>
      ),
    });
  }
  return (
    <div className="settings-groups" data-area={area.id}>
      <SettingColumns groups={columns} layout={layout} />
    </div>
  );
}
