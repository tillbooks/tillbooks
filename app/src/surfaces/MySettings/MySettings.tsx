/**
 * D178 point 7, Meine Einstellungen (`/my-settings`): every per-person preference on one page.
 *
 * Generic over `prefs_list` (G00 spec §10, US-G00.6): the areas, the defs, the values in force, the
 * defaults, the schemas and the en/de-CH texts all arrive from the engine's preference registry, so a
 * preference a later node adds (the rail arrangement, the bank columns) appears here with no edit. The
 * page reads the Studio's ONE preference store (`lib/prefs.ts`), so a change here moves the rail's theme
 * toggle in the same render, and the other way round.
 *
 * A choice applies at once: a preference is the person's own look, not a money commit and not a
 * workspace setting, so there is no Speichern, no reason and no dialog (D172's Einstellungen on the
 * Setup surface keep theirs). Each row carries "Standard" or the default it differs from and a reset;
 * each group carries a reset for the whole area. A refused write puts the value back and says why
 * beside the control it came from.
 *
 * Structured (`json`) preferences, such as an ordered list or the rail's arrangement, are shown in one
 * line as "Standard" or "Angepasst" with their reset and are edited where they live (the rail, the bank
 * columns), never as raw JSON here; that one line is also their whole state, so the meta line does not
 * repeat a default it cannot spell.
 *
 * Five states: the skeleton while `prefs_list` is in flight, the empty registry (with the way to the
 * workspace settings), the read error with Erneut versuchen, the groups, and the filtered-empty state of
 * the search with Filter zurücksetzen.
 */
import { useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useI18n } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import { usePref, usePrefsCatalog, usePrefsStore, type PrefValue, type PrefView, type PrefsStore } from '../../lib/prefs';
import { EmptyState, ErrorBanner, NoWorkspaceState, Skeleton, refusalText } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SettingColumns, SettingGroup, SettingRow } from '../../components/SettingRow';
import { IconButton } from '../../components/IconButton';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Segmented } from '../../components/Segmented';
import { Select } from '../../components/Select';
import { SettingSwitch, parseDraft } from '../Settings/SettingControl';
import { useChoiceStyle, withChoiceIcons } from '../Settings/choiceIcons';
import { useRailOptional } from '../../app/nav-prefs';
import './MySettings.css';

type Localised = { en: string; 'de-CH': string };

function textOf(text: Localised, locale: string): string {
  return locale === 'en' ? text.en : text['de-CH'];
}

/** The areas in registry order, each with its preferences in registry order. */
export function groupPrefs(prefs: readonly PrefView[]): { id: string; label: Localised; prefs: PrefView[] }[] {
  const groups: { id: string; label: Localised; prefs: PrefView[] }[] = [];
  for (const p of prefs) {
    const g = groups.find((x) => x.id === p.area.id);
    if (g === undefined) groups.push({ id: p.area.id, label: p.area.label, prefs: [p] });
    else g.prefs.push(p);
  }
  return groups;
}

/** Does `pref` match the search, in the current locale (label, description, area, key)? */
export function prefMatches(pref: PrefView, query: string, locale: string): boolean {
  const q = query.trim().toLocaleLowerCase();
  if (q === '') return true;
  return [textOf(pref.label, locale), textOf(pref.description, locale), textOf(pref.area.label, locale), pref.key]
    .some((s) => s.toLocaleLowerCase().includes(q));
}

export function MySettings() {
  const { t, locale } = useI18n();
  const workspaceId = useWorkspaceId();
  const { status, error, prefs, reload, store } = usePrefsCatalog();
  const [query, setQuery] = useState('');
  const searchId = useId();

  const shown = useMemo(() => (prefs ?? []).filter((p) => prefMatches(p, query, locale)), [prefs, query, locale]);

  if (workspaceId === null) return <NoWorkspaceState />;

  // D187 (the owner's pick "Einstellungen A"): one calm column; the search sits beside the title.
  const search =
    prefs !== null && prefs.length > 0 ? (
      <input
        id={searchId}
        className="field my-settings-search"
        type="search"
        aria-label={t('mySettings.search.label')}
        value={query}
        placeholder={t('mySettings.search.placeholder')}
        onChange={(e) => setQuery(e.target.value)}
      />
    ) : undefined;
  const header = (
    <SurfaceHeader
      title={t('mySettings.title')}
      titleId="my-settings-title"
      help={<SurfaceHelp surface="MySettings" />}
      actions={search}
    />
  );

  let body;
  if (prefs === null && status === 'error') {
    body = <ErrorBanner context="read" error={error ?? undefined} onRetry={() => void reload()} />;
  } else if (prefs === null) {
    // Skeleton carries its own role="status" wrapper.
    body = <Skeleton rows={4} labelKey="mySettings.loading" />;
  } else if (prefs.length === 0) {
    body = (
      <EmptyState
        title={t('mySettings.empty.title')}
        hint={t('mySettings.empty.hint')}
        action={{ label: t('mySettings.empty.action'), to: '/setup' }}
      />
    );
  } else {
    body = (
      <>
        {status === 'error' && <ErrorBanner context="read" error={error ?? undefined} onRetry={() => void reload()} />}
        {shown.length === 0 ? (
          <EmptyState
            title={t('mySettings.filtered.title', { query: query.trim() })}
            hint={t('mySettings.filtered.hint')}
            filtered={{ onClear: () => setQuery('') }}
          />
        ) : (
          <MySettingsGroups shown={shown} prefs={prefs ?? []} store={store} />
        )}
      </>
    );
  }

  return (
    <section className="my-settings" aria-labelledby="my-settings-title">
      {header}
      {body}
    </section>
  );
}

/**
 * D216 E1: the person's preferences by area, in the settings columns (`settings.layout`, two columns from 1200px).
 * Shared by this page and the Einstellungen shell, where Meine Einstellungen is the rail's first entry (E3).
 */
export function MySettingsGroups({ shown, prefs, store }: { shown: readonly PrefView[]; prefs: readonly PrefView[]; store: PrefsStore | null }) {
  const { t, locale } = useI18n();
  const [layout] = usePref<string>('settings.layout');
  const groups = groupPrefs(shown).map((group) => {
    const areaLabel = textOf(group.label, locale);
    const allInArea = prefs.filter((p) => p.area.id === group.id);
    const anyStored = allInArea.some((p) => !p.isDefault || p.stale);
    return {
      key: group.id,
      rows: group.prefs.length,
      node: (
        <SettingGroup
          title={areaLabel}
          dataKey={group.id}
          action={
            anyStored && store !== null ? (
              // D214 rules: a glyph, its words on hover and focus, never "Alle zurücksetzen" as text.
              <IconButton icon="reset" small name={t('mySettings.resetGroup')} context={areaLabel} onClick={() => void store.resetArea(group.id)} />
            ) : undefined
          }
        >
          {group.prefs.map((p) => (
            <PrefRow key={p.key} pref={p} />
          ))}
        </SettingGroup>
      ),
    };
  });
  return <SettingColumns groups={groups} layout={layout} />;
}

/** D216 E2: the unit of a number preference, shown inside its field instead of in its name ("Höhe ... (px)"). */
const PREF_UNITS: Readonly<Record<string, string>> = {
  'bank.detail_height': 'px',
  'bank.detail_width': 'px',
};

/**
 * D260 point 4: the structured preferences that have an editor of their own. Their row carries "Bearbeiten", which
 * opens it (the menu's arrangement and the favourites open the menu editor, the way the view menu does).
 */
const JSON_EDITORS: Readonly<Record<string, 'menu'>> = {
  'nav.menu_layout': 'menu',
  'nav.favourites': 'menu',
};

/** One preference: its words, its control, its default, its reset and its last refusal. */
export function PrefRow({
  pref,
  lead,
  marked,
  onCopyLink,
  noEditor = false,
}: {
  pref: PrefView;
  /** D260 round 3: the page already shows the editor (Menü und Bereiche), so the row offers no door to it. */
  noEditor?: boolean;
  /** D260: the mark column before the name (`settings.scope_mark`). */
  lead?: ReactNode;
  /** D260: the name with the searched words marked. */
  marked?: (text: string) => ReactNode;
  /** D260: copy a link to this preference (the `?focus=` deep link), a row tool on hover. */
  onCopyLink?: () => void;
}) {
  const { t, locale } = useI18n();
  const rail = useRailOptional();
  // The parent subscribes to the store and re-renders every row on a change, so a plain read is enough.
  const store = usePrefsStore();
  const ids = { label: useId() };
  const label = textOf(pref.label, locale);
  const error = store?.error(pref.key) ?? null;

  const format = (value: PrefValue): string => {
    const schema = pref.schema;
    if (schema.type === 'enum' && typeof value === 'string' && pref.valueLabels?.[value] !== undefined) {
      return textOf(pref.valueLabels[value] as Localised, locale);
    }
    if (schema.type === 'boolean') return value === true ? t('mySettings.yes') : t('mySettings.no');
    if (schema.type === 'json') return t('mySettings.json.default');
    return String(value);
  };

  const set = (next: PrefValue) => void store?.set(pref.key, next);

  // D187 (Einstellungen A): the name, what it does on its tooltip, the control on the right. The reset shows
  // only while the value is not the default; its tooltip names the default. A setting that holds only in
  // this workspace says so after its description (D214 rules: the page has no sentence of its own).
  const description = (
    <>
      {textOf(pref.description, locale)}
      {pref.scope !== 'person' && <> {t('mySettings.scope.workspace')}</>}
    </>
  );
  const editor = JSON_EDITORS[pref.key];
  const onEdit = editor === 'menu' && rail !== null && !noEditor ? () => rail.setCustomising(true) : undefined;
  return (
    <SettingRow
      label={marked === undefined ? label : marked(label)}
      labelId={ids.label}
      description={description}
      dataKey={pref.key}
      {...(lead !== undefined ? { lead } : {})}
      {...(onCopyLink !== undefined ? { tools: <IconButton icon="copy" small name={t('mySettings.copyLink')} context={label} onClick={onCopyLink} /> } : {})}
      reset={
        !pref.isDefault || pref.stale
          ? { defaultLabel: pref.schema.type === 'json' ? '' : format(pref.default), onReset: () => void store?.reset(pref.key) }
          : undefined
      }
      status={
        <>
          {pref.stale && (
            <p className="status-line my-settings-stale" role="status">
              {t('mySettings.stale')}
            </p>
          )}
          {error !== null && (
            <p className="status-line status-error my-settings-error" role="alert">
              {refusalText(t, error, { own: 'mySettings.refusal' })}
            </p>
          )}
        </>
      }
    >
      <PrefControl pref={pref} labelId={ids.label} describedBy={`${ids.label}-desc`} disabled={store === null} onChange={set} onEdit={onEdit} />
    </SettingRow>
  );
}

/** A control fitted to the schema. A choice applies at once; a typed value applies on Enter or on leaving. */
function PrefControl({
  pref,
  labelId,
  describedBy,
  disabled,
  onChange,
  onEdit,
}: {
  pref: PrefView;
  labelId: string;
  describedBy: string;
  disabled: boolean;
  onChange: (next: PrefValue) => void;
  /** D260: open the editor a structured preference has (the menu editor), shown as "Bearbeiten". */
  onEdit?: (() => void) | undefined;
}) {
  const { t, locale } = useI18n();
  const choiceStyle = useChoiceStyle();
  const schema = pref.schema;

  if (schema.type === 'enum') {
    // D214 point 8: Farbschema and Dichte as icons, their words on hover and focus (`settings.choice_style`).
    const options = withChoiceIcons(
      pref.key,
      schema.values.map((v) => ({
        value: v,
        label: pref.valueLabels?.[v] === undefined ? v : textOf(pref.valueLabels[v] as Localised, locale),
      })),
      choiceStyle,
    );
    const current = typeof pref.value === 'string' ? pref.value : String(pref.value);
    return options.length <= 5 ? (
      <Segmented options={options} value={current} onChange={onChange} labelledBy={labelId} disabled={disabled} />
    ) : (
      <Select
        value={current}
        options={options}
        onChange={onChange}
        ariaLabel={textOf(pref.label, locale)}
        describedBy={describedBy}
        disabled={disabled}
        fitLongest
      />
    );
  }

  if (schema.type === 'boolean') {
    // D260 fix round: one switch look everywhere, the workspace settings' own.
    return <SettingSwitch on={pref.value === true} labelledBy={labelId} disabled={disabled} onToggle={() => onChange(pref.value !== true)} />;
  }

  if (schema.type === 'json') {
    return (
      <>
        <span className="my-settings-json" id={`${labelId}-json`}>
          {pref.isDefault ? t('mySettings.json.default') : t('mySettings.json.custom')}
        </span>
        {onEdit !== undefined ? (
          <button type="button" className="btn btn--secondary btn--sm" aria-describedby={`${labelId}-json`} onClick={onEdit}>
            {t('mySettings.json.edit')}
          </button>
        ) : (
          <IconButton icon="info" small context={t('mySettings.json.hint')} />
        )}
      </>
    );
  }

  return <TypedField pref={pref} labelId={labelId} describedBy={describedBy} disabled={disabled} onChange={onChange} />;
}

/** A number or a text: the draft applies on Enter or on leaving the field, and only when it fits. */
function TypedField({
  pref,
  labelId,
  describedBy,
  disabled,
  onChange,
}: {
  pref: PrefView;
  labelId: string;
  describedBy: string;
  disabled: boolean;
  onChange: (next: PrefValue) => void;
}) {
  const { t } = useI18n();
  const schema = pref.schema;
  const [draft, setDraft] = useState(String(pref.value));
  useEffect(() => setDraft(String(pref.value)), [pref.value]);
  if (schema.type !== 'integer' && schema.type !== 'number' && schema.type !== 'string') return null;
  const parsed = parseDraft(schema, draft);
  const hintId = `${labelId}-bounds`;

  const commit = () => {
    if (parsed === undefined) {
      setDraft(String(pref.value));
      return;
    }
    if (parsed !== pref.value) onChange(parsed);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') commit();
    if (event.key === 'Escape') setDraft(String(pref.value));
  };

  // D216 E2: the unit inside the field ("320 px"), the range on hover and for a screen reader, never a visible line.
  const unit = PREF_UNITS[pref.key] ?? '';
  const bounds = schema.type === 'string' ? undefined : t('mySettings.bounds', { min: String(schema.min), max: String(schema.max) });
  return (
    <span className={unit !== '' ? 'my-settings-typed my-settings-typed--unit' : 'my-settings-typed'} title={bounds}>
      <input
        className="field"
        inputMode={schema.type === 'string' ? undefined : 'numeric'}
        value={draft}
        disabled={disabled}
        aria-labelledby={labelId}
        aria-describedby={schema.type === 'string' ? describedBy : `${describedBy} ${hintId}`}
        aria-invalid={parsed === undefined || undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
      {unit !== '' && <span className="my-settings-unit">{unit}</span>}
      {bounds !== undefined && (
        <span className="visually-hidden" id={hintId}>
          {bounds}
        </span>
      )}
    </span>
  );
}

export default MySettings;
