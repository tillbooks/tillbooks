/**
 * G07, Suche (`/search`): the paginated results page over `search_global`.
 *
 * ONE READ VERB, NO WRITE OF ITS OWN. The page renders grouped, ranked hits and hands every one
 * straight to its owning surface via the engine-supplied `route` (spec §6: never a G07-owned
 * detail view, no dead ends). The only write it can issue is G00's `create_saved_view`, scoped to
 * `entityKind:'global_search'` (US-G07.4), and that verb belongs to G00.
 *
 * THE URL IS THE STATE: `?q=` and `?kinds=` survive a reload and are shareable (US-G07.3). Scope
 * chips are rights-FILTERED as a courtesy (`can()` over each kind's read capability); the engine
 * is the enforcement and silently omits what the caller could not open (US-G07.5), so there is no
 * whole-screen padlock here by design: search itself carries no gate.
 *
 * DATA HONESTY: no relevance score is shown (the engine computes none), a partial adapter failure
 * renders its own inline notice while the healthy groups still answer, and the empty state always
 * offers a way out (widen the scope, shorten the term), never a bare "no data".
 *
 * ONE OMNIBOX (K-04, D137). The page used to carry its own search field and a primary "Suchen"
 * button beside the command palette: two inputs for one job, each with its own ranking. Now the
 * palette is the only field. This page is where "Alle Treffer" lands: the list, the entity facets as
 * the shared FilterChips, the saved searches. "Suche ändern" opens the palette on the current query,
 * and a deep link (`/search?q=`, a bookmark) opens the palette prefilled, while a hop from the
 * palette itself (`state.fromPalette`) does not reopen it.
 */
import { usePageParams } from '../../lib/addressState';
import { IconButton } from '../../components/IconButton';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, formatMoney, useI18n, useT } from '../../i18n';
import { searchSettings, useSearchOptions, useSettingsIndex, type Locale } from '../../lib/settings-index';
import { useCapabilities } from '../../lib/capabilities';
import { EmptyState, ErrorBanner, NoWorkspaceState, Skeleton } from '../../components/states';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterChips } from '../../components/FilterChips';
import { markWords } from '../../components/markWords';
import { NavIcon } from '../../app/nav-icons';
import { useKeyboardOptional } from '../../app/keyboard';
import {
  KIND_DISPLAY,
  SEARCHABLE_KIND_IDS,
  parseSavedSearches,
  parseSearch,
  type SavedSearch,
  type SearchHit,
  type SearchModel,
  type SearchableKind,
  hitHref,
} from './model';
import './Search.css';

export const MIN_QUERY_LENGTH = 2;
const PAGE_LIMIT = 50;

/** The `?kinds=` param, parsed against the mirror so a stale URL never sends an unknown kind. */
function kindsFromParam(raw: string | null): SearchableKind[] {
  if (raw === null || raw.length === 0) return [];
  return raw
    .split(',')
    .filter((k): k is SearchableKind => (SEARCHABLE_KIND_IDS as readonly string[]).includes(k));
}

export function Search() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const { can } = useCapabilities();
  const [params, setParams] = usePageParams();
  const location = useLocation();
  const keyboard = useKeyboardOptional();

  const q = params.get('q') ?? '';
  const kinds = useMemo(() => kindsFromParam(params.get('kinds')), [params]);
  // D216 W1: the settings and the person's preferences, by the one matcher the settings field and Cmd K use.
  const { locale } = useI18n();
  const settingsIndex = useSettingsIndex(workspaceId, locale as Locale);
  const { typos } = useSearchOptions();
  const settingHits = useMemo(
    () => (q.trim().length === 0 ? [] : searchSettings(settingsIndex, q, { typos }).filter((h) => h.entry.kind === 'setting').slice(0, 8)),
    [settingsIndex, q, typos],
  );

  /** Open the one omnibox, on the current query when there is one (K-04). */
  const openPalette = useCallback(() => keyboard?.openPalette(q), [keyboard, q]);

  // K-04: a deep link or a bookmark opens the palette prefilled, once; arriving FROM the palette's
  // "Alle Treffer" (state.fromPalette) does not reopen what the person just left.
  const openedForKey = useRef<string | null>(null);
  useEffect(() => {
    const fromPalette = (location.state as { fromPalette?: boolean } | null)?.fromPalette === true;
    if (fromPalette || keyboard === null || openedForKey.current === location.key) return;
    openedForKey.current = location.key;
    keyboard.openPalette(q);
    // Once per arrival: the query changing under the open palette must not re-trigger it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);

  const [model, setModel] = useState<SearchModel | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [saved, setSaved] = useState<SavedSearch[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveName, setSaveName] = useState('');
  /** Why the search was not saved: its name is taken, or the engine's own refusal. */
  const [saveError, setSaveError] = useState<'taken' | Err | null>(null);
  const [appending, setAppending] = useState(false);
  const requestSeq = useRef(0);
  const saveKey = useRef('');

  /** The chips on offer: every kind whose read capability the actor holds (courtesy filter). */
  const offeredKinds = useMemo(
    () => SEARCHABLE_KIND_IDS.filter((kind) => can(KIND_DISPLAY[kind].readCapability)),
    [can],
  );

  const runSearch = useCallback(async () => {
    if (workspaceId === null || q.trim().length < MIN_QUERY_LENGTH) {
      setModel(null);
      return;
    }
    const seq = (requestSeq.current += 1);
    setLoading(true);
    setFailed(false);
    const input: Record<string, unknown> = { workspaceId, q, limit: PAGE_LIMIT };
    if (kinds.length > 0) input.entityKinds = kinds;
    const response = await client.call('search_global', input);
    if (seq !== requestSeq.current) return;
    if (isErr(response.body)) {
      // `query_too_short` cannot reach here (the guard above), so any rejection is a real failure.
      setFailed(true);
      setModel(null);
      setLoading(false);
      return;
    }
    const parsed = parseSearch(response.body);
    if (parsed === null) {
      setFailed(true);
      setModel(null);
    } else {
      setModel(parsed);
    }
    setLoading(false);
  }, [client, workspaceId, q, kinds]);

  useEffect(() => {
    void runSearch();
  }, [runSearch]);

  const loadSaved = useCallback(async () => {
    if (workspaceId === null) return;
    const response = await client.call('list_saved_views', { workspaceId, entityKind: 'global_search' });
    if (!isErr(response.body)) setSaved(parseSavedSearches(response.body));
  }, [client, workspaceId]);

  useEffect(() => {
    void loadSaved();
  }, [loadSaved]);

  const commit = (nextQ: string, nextKinds: SearchableKind[]) => {
    const next = new URLSearchParams();
    if (nextQ.length > 0) next.set('q', nextQ);
    if (nextKinds.length > 0) next.set('kinds', nextKinds.join(','));
    setParams(next);
  };


  const loadMore = async () => {
    if (workspaceId === null || model === null || model.nextCursor === null) return;
    setAppending(true);
    const input: Record<string, unknown> = { workspaceId, q, limit: PAGE_LIMIT, cursor: model.nextCursor };
    if (kinds.length > 0) input.entityKinds = kinds;
    const response = await client.call('search_global', input);
    setAppending(false);
    if (isErr(response.body)) return;
    const page = parseSearch(response.body);
    if (page === null) return;
    setModel({ ...page, hits: [...model.hits, ...page.hits] });
  };

  const saveSearch = async () => {
    if (workspaceId === null || q.trim().length < MIN_QUERY_LENGTH) return;
    const name = saveName.trim().length > 0 ? saveName.trim() : q.trim();
    if (saved.some((entry) => entry.name.trim().toLowerCase() === name.toLowerCase())) {
      setSaveError('taken');
      return;
    }
    const response = await client.call('create_saved_view', {
      workspaceId,
      entityKind: 'global_search',
      name,
      filters: { q, ...(kinds.length > 0 ? { entityKinds: kinds } : {}) },
      // One key per opened form: a second click saves once, and a name used before (since deleted) is free again.
      idempotencyKey: saveKey.current,
    });
    if (isErr(response.body)) setSaveError(response.body);
    else {
      setSaving(false);
      setSaveName('');
      await loadSaved();
    }
  };

  const openSave = () => {
    saveKey.current = crypto.randomUUID();
    setSaveError(null);
    setSaving(true);
  };

  if (workspaceId === null) return <NoWorkspaceState />;

  const groups = new Map<SearchableKind, SearchHit[]>();
  if (model !== null) {
    for (const hit of model.hits) {
      const list = groups.get(hit.entityKind);
      if (list === undefined) groups.set(hit.entityKind, [hit]);
      else list.push(hit);
    }
  }

  const tooShort = q.trim().length < MIN_QUERY_LENGTH;
  const isEmpty = !loading && !failed && model !== null && model.hits.length === 0;

  return (
    <section className="search-page" aria-labelledby="search-title">
      <SurfaceHeader
        title={t('search.route.title')}
        titleId="search-title"
        help={<SurfaceHelp surface="Search" />}
        actions={
          keyboard !== null ? (
            <IconButton
              icon="search"
              name={q.trim().length > 0 ? t('search.action.change') : t('search.action.open')}
              context={t('search.route.title')}
              onClick={openPalette}
            />
          ) : undefined
        }
      />
      {!tooShort && (
        <div className="search-controls">
          <p className="search-query">
            {t('search.queryLead')} <span className="search-query-term">{q}</span>
          </p>
          {/* US-G07.3: the scope, as the shared facet chips (K-11). Rights-filtered; the engine
              enforces regardless. None selected searches every kind. */}
          <FilterChips
            label={t('search.scope.label')}
            chips={offeredKinds.map((kind) => ({ value: kind, label: t(KIND_DISPLAY[kind].labelKey) }))}
            selected={kinds}
            onChange={(next) => commit(q, next)}
          />
        </div>
      )}

      {saved.length > 0 && (
        <nav className="search-saved" aria-label={t('search.savedSearch.list')}>
          <h2 className="search-saved-title">{t('search.savedSearch.list')}</h2>
          <ul className="search-saved-list">
            {saved.map((entry) => (
              <li key={entry.viewId}>
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => commit(entry.q, entry.entityKinds)}>
                  {entry.name}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}

      {/* K-33: no query yet names what is missing and offers the one field there is. */}
      {tooShort && (
        <EmptyState
          title={q.trim().length === 0 ? t('search.noQuery.title') : t('search.hint.minLength')}
          hint={t('search.noQuery.hint')}
          action={keyboard !== null ? { label: t('search.action.open'), onClick: openPalette } : undefined}
        />
      )}

      {!tooShort && loading && <Skeleton rows={6} height={40} labelKey="search.loading" />}
      {!tooShort && !loading && failed && <ErrorBanner context="read" onRetry={() => void runSearch()} />}

      {!tooShort && !loading && !failed && model !== null && model.failedKinds.length > 0 && (
        <p className="search-partial" role="status">
          {t('search.error.partial')}
        </p>
      )}
      {!tooShort && !loading && !failed && model !== null && model.truncatedKinds.length > 0 && (
        <p className="search-partial" role="status">
          {t('search.error.truncated', { kinds: model.truncatedKinds.map((kind) => (kind in KIND_DISPLAY ? t(KIND_DISPLAY[kind as SearchableKind].labelKey) : kind)).join(', ') })}
        </p>
      )}

      {/* D216 W1: the settings whose words the query names, above the records (a hit opens its row). */}
      {settingHits.length > 0 && kinds.length === 0 && (
        <section className="search-group search-group--settings" aria-label={t('search.settings')}>
          <h2 className="search-group-title">
            <NavIcon name="setup" className="search-group-icon" size={16} />
            {t('search.settings')}
          </h2>
          <ul className="search-hit-list">
            {settingHits.map(({ entry }) => (
              <li key={`setting-${entry.id}`}>
                <button type="button" className="search-hit" onClick={() => navigate(entry.route)}>
                  <span className="search-hit-title">{`${entry.areaLabel} · ${entry.label}`}</span>
                  {entry.current !== '' && <span className="search-hit-snippet">{entry.current}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* K-33: a facet that hides every hit is a FILTERED empty state (clear the facets); an empty
          search over every kind offers to change the search. */}
      {isEmpty &&
        (kinds.length > 0 ? (
          <EmptyState
            title={t('search.emptyScoped', { q })}
            hint={t('search.emptyHint')}
            filtered={{ onClear: () => commit(q, []), clearLabel: t('search.action.widenScope') }}
          />
        ) : (
          <EmptyState
            title={t('search.empty', { q })}
            hint={t('search.emptyHint')}
            action={keyboard !== null ? { label: t('search.action.change'), onClick: openPalette } : undefined}
          />
        ))}

      {!tooShort && !loading && !failed && model !== null && model.hits.length > 0 && (
        <div className="search-results">
          {[...groups.entries()].map(([kind, hits]) => (
            <section key={kind} className="search-group" aria-label={t(KIND_DISPLAY[kind].labelKey)}>
              <h2 className="search-group-title">
                <NavIcon name={KIND_DISPLAY[kind].icon} className="search-group-icon" size={16} />
                {t(KIND_DISPLAY[kind].labelKey)}
              </h2>
              <ul className="search-hit-list">
                {hits.map((hit) => (
                  <li key={`${hit.entityKind}-${hit.entityId}`}>
                    <button
                      type="button"
                      className="search-hit"
                      onClick={() => navigate(hitHref(hit))}
                    >
                      <span className="search-hit-title">{markWords(hit.title, q)}</span>
                      {(hit.date !== undefined || hit.amountMinor !== undefined) && (
                        <span className="search-hit-facts">
                          {hit.date !== undefined && <span>{formatDate(hit.date)}</span>}
                          {hit.amountMinor !== undefined && <span>{formatMoney(hit.amountMinor, hit.currency ?? 'CHF', { signed: true })}</span>}
                        </span>
                      )}
                      {hit.snippet !== undefined && (
                        <span className="search-hit-snippet">
                          {hit.matchedVia === 'custom_field'
                            ? t('search.result.matchedVia.customField', { snippet: hit.snippet })
                            : markWords(hit.snippet, q)}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}

          <div className="search-foot">
            {model.hasMore && (
              <button type="button" className="btn btn--secondary" disabled={appending} onClick={() => void loadMore()}>
                {t('search.action.more')}
              </button>
            )}
            {saving ? (
              <form
                className="search-save-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveSearch();
                }}
              >
                <input
                  type="text"
                  className="field search-save-name"
                  value={saveName}
                  onChange={(event) => {
                    setSaveName(event.target.value);
                    setSaveError(null);
                  }}
                  placeholder={q}
                  aria-label={t('search.savedSearch.name')}
                  aria-invalid={saveError === 'taken' || undefined}
                  aria-describedby={saveError === 'taken' ? 'search-save-taken' : undefined}
                />
                <button type="submit" className="btn btn--secondary">
                  {t('search.savedSearch.confirm')}
                </button>
                <button type="button" className="btn btn--ghost" onClick={() => setSaving(false)}>
                  {t('search.savedSearch.cancel')}
                </button>
                {saveError === 'taken' && (
                  <p id="search-save-taken" className="field-error" role="alert">
                    {t('search.savedSearch.taken')}
                  </p>
                )}
              </form>
            ) : (
              <button type="button" className="btn btn--ghost" onClick={openSave}>
                {t('search.savedSearch.save')}
              </button>
            )}
          </div>
          {saving && saveError !== null && saveError !== 'taken' && <ErrorBanner error={saveError} />}
        </div>
      )}
    </section>
  );
}

export default Search;
