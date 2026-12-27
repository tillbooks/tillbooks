/**
 * «Eigene Felder» (G00): what a company records beyond what TILL ships with, one list per kind of record (the owner's
 * pick of 23.12.2026, option A «Zeile in der Liste»).
 *
 * One line per field. It opens below itself, where everything about the field stands and is stored at once, with
 * «Rückgängig» (`customization.save_mode`). «Neues Feld» is a line over the list: a name, a type, Enter. No key, no
 * English name and no second page is asked for.
 *
 * A PROPOSAL IS A LINE LIKE THE OTHERS, marked. An agent's field does nothing until a person releases it, and this is the
 * only page that shows it (P8), so it stands in the list and says so.
 *
 * NOTHING IS DELETED. Archiving a field, retiring a value and turning a proposal down keep what is recorded, and the
 * page says how much that is.
 *
 * The saved views are the last tab, over the same kinds of record; they have their own right (`manage_saved_views`), so
 * a role may hold one and only read the other. The engine is the gate for every write; a control a person may not use is
 * not drawn.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { usePageParams } from '../../lib/addressState';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { csvText, downloadCsv } from '../../lib/csv';
import { plainNumber } from '../../lib/plainNumber';
import { usePref } from '../../lib/prefs';
import { useSetting } from '../../lib/useSetting';
import { useWorkspaceId } from '../../app/workspace';
import { useCapabilities, CAP } from '../../lib/capabilities';
import { useI18n, useT } from '../../i18n';
import { PickerButton } from '../../components/AccountCombobox';
import { DataTable } from '../../components/DataTable';
import { HeaderFilterButton } from '../../components/HeaderFilter';
import { HeadSearch } from '../../components/HeadSearch';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { PageViewMenu } from '../../components/PageViewMenu';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Tabs } from '../../components/Tabs';
import { useUndoToast } from '../../components/UndoToast';
import { PlusGlyph, SparkGlyph, StatusChangedGlyph, StatusInactiveGlyph } from '../../components/icons';
import { CheckGlyph } from '../../components/states/glyphs';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { useHasRoom, usePhone } from '../Journal/usePhone';
import { inkOf } from '../../components/columnKind';
import { tabsThatFit, useWidth } from './tabsThatFit';
import { labelFor, type FieldDefDto } from './CustomFieldRow';
import { FieldDetail } from './FieldDetail';
import { isChoice, matches, mergePatch, patchSize, valuesShort, withPatch, type CountedField, type FieldPatch } from './fieldModel';
import { TypeWord } from './FieldParts';
import { groupOf, isUsual, KIND_GROUPS, USUAL_KINDS } from './kinds';
import { NewFieldRow, onWord, type NewField } from './NewFieldRow';
import { SavedViews } from './SavedViews';
import './Customization.css';

interface KindCount {
  entityKind: string;
  fields: number;
  drafts: number;
  archived: number;
}

interface Loaded {
  entityKind: string;
  /** Missing when the person does not read every record of the kind: then no number is said, and never a zero. */
  records?: number;
  fields: readonly CountedField[];
}

const VIEWS = 'views';
/** Beside its words, in px: a tab's padding, border and gap; the padding and the arrow of «Weitere». */
const TAB_AIR = 40;
const FURTHER_AIR = 58;
const TAB_WEIGHT = 500;
const NONE: readonly CountedField[] = [];
const NO_KINDS: readonly KindCount[] = [];
const VIEW_KEYS = ['customization.field_create', 'customization.save_mode'] as const;

export function Customization() {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const caps = useCapabilities();
  const titleId = useId();
  const phone = usePhone();
  const [listRef, room] = useHasRoom(720);
  const [rowRef, rowWidth] = useWidth();
  const wide = rowWidth === null || rowWidth >= 1000;
  const toast = useUndoToast();
  const [create] = usePref<string>('customization.field_create');
  const [saveMode] = usePref<string>('customization.save_mode');
  const ownEnglish = useSetting(workspaceId, 'customization.field_label_en') === 'own';

  const page = useRef<HTMLElement | null>(null);
  const addButton = useRef<HTMLButtonElement | null>(null);
  const [params, setParams] = usePageParams();
  const [kinds, setKinds] = useState<readonly KindCount[] | null>(null);
  /** The counts could not be read: the four usual kinds still open. */
  const [kindsFailed, setKindsFailed] = useState(false);
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [pending, setPending] = useState<Readonly<Record<string, FieldPatch>>>({});
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [viewsKind, setViewsKind] = useState<string>(USUAL_KINDS[0]);

  const editable = caps.can(CAP.manageCustomFields);
  const collect = saveMode === 'button';
  const known = kinds ?? NO_KINDS;
  const asked = params.get('tab');
  const onViews = asked === VIEWS;
  const usual = USUAL_KINDS.filter((kind) => kinds === null || known.some((k) => k.entityKind === kind));
  const entityKind = asked !== null && (known.some((k) => k.entityKind === asked) || (kindsFailed && isUsual(asked))) ? asked : (usual[0] ?? known[0]?.entityKind ?? USUAL_KINDS[0]);

  const readKinds = useCallback(async () => {
    if (workspaceId === null) return;
    const { body } = await client.call('list_field_kinds', { workspaceId });
    setKindsFailed(isErr(body));
    if (!isErr(body)) setKinds((body as unknown as { kinds?: readonly KindCount[] }).kinds ?? NO_KINDS);
  }, [client, workspaceId]);

  // A write or an undo can end after another kind was opened: what is read, and said, is always the kind that is open.
  const openKind = useRef(entityKind);
  openKind.current = entityKind;
  const readFields = useCallback(async () => {
    if (workspaceId === null) return;
    const kind = openKind.current;
    // Proposals and archived fields are asked for by name: this is the page where both are acted on.
    const { body } = await client.call('list_field_defs', { workspaceId, entityKind: kind, includeArchived: true, includeDrafts: true, withCounts: true });
    if (openKind.current !== kind) return;
    if (isErr(body)) return setError(body);
    const b = body as unknown as { records?: number; fieldDefs: readonly CountedField[] };
    setError(null);
    setData({ entityKind: kind, ...(b.records === undefined ? {} : { records: b.records }), fields: b.fieldDefs });
  }, [client, workspaceId]);

  useEffect(() => void readKinds(), [readKinds]);
  const ready = kindsFailed || (kinds !== null && kinds.length > 0);
  useEffect(() => {
    // Which kinds there are comes first: a person who may not read contacts is not asked about them.
    if (ready) void readFields();
  }, [ready, readFields, entityKind]);

  const here = data !== null && data.entityKind === entityKind ? data : null;
  const every = here?.fields ?? NONE;
  const records = here?.records;
  const live = useMemo(() => every.filter((f) => !f.archived && !f.draft), [every]);
  const archived = every.filter((f) => f.archived).length;

  /** Close what belongs to the kind that is left. */
  const goTo = (tab: string) => {
    if (tab !== VIEWS) setViewsKind(tab);
    setAdding(false);
    setOpenKey(null);
    setQuery('');
    setParams(
      (now) => {
        const next = new URLSearchParams(now);
        next.set('tab', tab);
        return next;
      },
      { replace: true },
    );
  };

  // ---- what the list shows
  const rows = useMemo(() => every.filter((f) => showArchived || !f.archived).map((f) => withPatch(f, pending[f.fieldDefId])), [every, showArchived, pending]);
  const wordsOf = useCallback(
    (f: CountedField): string[] => [
      ...Object.values(f.labelI18n),
      t(`customization.fields.type.${f.type}`),
      ...(f.options ?? []),
      ...(f.retiredOptions ?? []),
      t(f.required ? 'customization.fields.required' : 'customization.search.optional'),
      ...(f.draft ? [t('customization.draft.mark'), t('customization.history.agent')] : []),
      ...(f.archived ? [t('customization.fields.archivedMark')] : []),
      ...(f.filled === 0 ? [t('customization.search.unused')] : []),
    ],
    [t],
  );
  const keep = useCallback((f: CountedField) => query.trim() === '' || matches(query, wordsOf(f)), [query, wordsOf]);
  const filledText = useCallback((f: CountedField) => (f.draft || f.filled === undefined ? '' : records === undefined ? plainNumber(f.filled) : t('customization.values.of', { n: plainNumber(f.filled), all: plainNumber(records) })), [records, t]);

  const columns = useMemo<TableColumn<CountedField>[]>(() => {
    const mark = (f: CountedField) => (
      <>
        {f.draft && (
          <span className="own-mark">
            <SparkGlyph size={16} />
            {t('customization.draft.mark')}
          </span>
        )}
        {f.archived && (
          <span className="own-mark own-dim">
            <StatusInactiveGlyph size={16} />
            {t('customization.fields.archivedMark')}
          </span>
        )}
        {pending[f.fieldDefId] !== undefined && (
          <span className="own-mark own-dim">
            <StatusChangedGlyph size={16} />
            {t('customization.pending.mark')}
          </span>
        )}
      </>
    );
    const required = (
      <span className="own-mark">
        <CheckGlyph size={16} />
        {t('customization.fields.required')}
      </span>
    );
    return [
      {
        key: 'name',
        header: t('customization.fields.colLabel'),
        name: true,
        value: (f) => labelFor(f, locale),
        render: (f) =>
          phone ? (
            <span className="own-two">
              <span className="own-two__first">
                <span className="own-name">
                  <span className="own-name__word">{labelFor(f, locale)}</span>
                  {mark(f)}
                </span>
                {f.required && required}
              </span>
              <span className="own-two__more own-dim">
                <TypeWord type={f.type} />
                <span>{filledText(f)}</span>
              </span>
            </span>
          ) : (
            <span className="own-name">
              <span className="own-name__word">{labelFor(f, locale)}</span>
              {mark(f)}
            </span>
          ),
      },
      // A glyph with its word, so the list reads it as one mark and never cuts it.
      { key: 'type', header: t('customization.fields.typeLabel'), kind: 'category', value: (f) => t(`customization.fields.type.${f.type}`), render: (f) => <span className="status-word"><TypeWord type={f.type} /></span> },
      { key: 'values', header: t('customization.values.title'), value: (f) => f.options ?? [], render: (f) => (isChoice(f.type) ? <span className="own-dim">{valuesShort(f.options ?? [], wide ? 28 : 16)}</span> : null) },
      {
        key: 'required',
        header: t('customization.fields.required'),
        kind: 'category',
        value: (f) => t(f.required ? 'customization.fields.required' : 'customization.search.optional'),
        render: (f) => (f.required ? required : null),
      },
      { key: 'filled', header: t('customization.values.filled'), kind: 'number', value: (f) => (f.draft ? null : (f.filled ?? null)), render: filledText },
    ];
  }, [t, locale, phone, wide, filledText, pending]);

  const list = useTableList<CountedField>({ id: 'own-fields', columns, rows, rowKey: (f) => f.fieldDefId, loads: 'all', keep });
  // A phone draws two lines per field; sort and filter reach every column from the head's icon. Everywhere else each
  // column the person has on is drawn, and a list that is still too wide scrolls inside its frame.
  const drawn = phone ? { ...list, columns: list.columns.filter((c) => c.key === 'name') } : list;

  // ---- acts
  /** One write; what is on the page stays there while it is read again. The body, or null once the refusal is said. */
  const write = useCallback(
    async (verb: string, input: Record<string, unknown>, quiet = false): Promise<{ body: Record<string, unknown> } | { refused: Err }> => {
      setBusy(true);
      try {
        const { body } = await (client.call as (verb: string, input: Record<string, unknown>) => Promise<{ body: Err | Record<string, unknown> }>)(verb, { workspaceId, ...input, idempotencyKey: crypto.randomUUID() });
        if (refusedBody(body)) {
          if (!quiet) toast.refuse(refusalText(t, body, { own: 'customization.error' }));
          return { refused: body };
        }
        await Promise.all([readFields(), readKinds()]);
        return { body };
      } finally {
        setBusy(false);
      }
    },
    [client, workspaceId, readFields, readKinds, t, toast],
  );
  const back = (verb: string, input: Record<string, unknown>) => async () => 'body' in (await write(verb, input));

  const openField = (field: Pick<FieldDefDto, 'fieldDefId' | 'archived'>) => {
    setAdding(false);
    setQuery('');
    if (list.view.activeCount > 0) list.view.clearAll();
    if (field.archived) setShowArchived(true);
    setOpenKey(field.fieldDefId);
    setFresh(null);
  };

  const add = async (field: NewField): Promise<Err | null> => {
    const done = await write(
      'define_field',
      {
        entityKind,
        // This line only adds: a key somebody took meanwhile is refused, never written over.
        newField: true,
        labelI18n: { 'de-CH': field.name, ...(field.en === '' ? {} : { en: field.en }) },
        type: field.type,
        // Behind the fields that are there, on the list and on the record.
        sort: every.reduce((last, f) => Math.max(last, f.sort), -1) + 1,
        ...(field.options.length > 0 ? { options: field.options } : {}),
        ...(field.key === '' ? {} : { key: field.key }),
      },
      true,
    );
    if ('refused' in done) return done.refused;
    const made = done.body['fieldDef'] as FieldDefDto;
    openField(made);
    setFresh(made.fieldDefId);
    toast.say(t((records ?? 0) > 0 ? 'customization.said.added' : 'customization.said.addedNone', { name: field.name, records: onWord(t, entityKind, records ?? 0) }), back('archive_field', { fieldDefId: made.fieldDefId }));
    return null;
  };

  /** What a change did, in the toast's one line. */
  const said = (field: CountedField, patch: FieldPatch): string => {
    if (patchSize(patch) > 1 && (patch.addOptions?.length ?? 0) !== patchSize(patch)) return t('customization.said.several', { name: labelFor(field, locale), n: patchSize(patch) });
    if (patch.labelI18n?.['de-CH'] !== undefined) return t('customization.said.renamed', { name: patch.labelI18n['de-CH'] });
    if (patch.labelI18n !== undefined) return patch.labelI18n['en'] === '' ? t('customization.said.englishGone') : t('customization.said.english', { name: patch.labelI18n['en'] ?? '' });
    if (patch.type !== undefined) return t('customization.said.type', { type: t(`customization.fields.type.${patch.type}`) });
    if (patch.addOptions !== undefined) return t('customization.said.valueAdded', { values: patch.addOptions.join(', ') });
    if (patch.dropOptions !== undefined) {
      const value = patch.dropOptions[0] ?? '';
      if (field.optionCounts === undefined) return t('customization.history.removed', { values: value });
      const n = field.optionCounts[value] ?? 0;
      return n === 0 ? t('customization.said.valueGone', { value }) : t('customization.said.valueRetired', { value, records: onWord(t, entityKind, n) });
    }
    const empty = records === undefined || field.filled === undefined ? 0 : records - field.filled;
    if (patch.required !== true) return t('customization.said.optional');
    return empty > 0 ? t('customization.said.requiredEmpty', { n: plainNumber(empty) }) : t('customization.said.required');
  };

  const store = async (field: CountedField, patch: FieldPatch, quiet = false): Promise<Err | null> => {
    const done = await write('update_field', { fieldDefId: field.fieldDefId, ...patch }, quiet);
    if ('refused' in done) return done.refused;
    if (done.body['changed'] !== false) toast.say(said(field, patch), back('update_field', { fieldDefId: field.fieldDefId, ...(done.body['before'] as Record<string, unknown>) }));
    return null;
  };

  const change = async (field: CountedField, patch: FieldPatch, quiet?: boolean): Promise<Err | null> => {
    if (!collect) return store(field, patch, quiet);
    setPending((all) => withKey(all, field.fieldDefId, mergePatch(field, all[field.fieldDefId], patch)));
    return null;
  };
  const drop = (fieldDefId: string) => setPending((all) => withKey(all, fieldDefId, undefined));

  const archive = async (field: CountedField) => {
    const at = list.rows.findIndex((f) => f.fieldDefId === field.fieldDefId);
    const done = await write('archive_field', { fieldDefId: field.fieldDefId });
    if ('refused' in done) return;
    if (openKey === field.fieldDefId && !showArchived) setOpenKey(null);
    drop(field.fieldDefId);
    // Every stored value, an archived record's too; not told is not said.
    const n = field.held ?? 0;
    const used = Number(done.body['referencingViews'] ?? 0);
    const text = field.draft
      ? t('customization.said.dropped')
      : [t(n === 0 ? 'customization.said.archived' : n === 1 ? 'customization.said.archivedOne' : 'customization.said.archivedMany', { n: plainNumber(n) }), ...(used > 0 ? [t(used === 1 ? 'customization.said.inViewOne' : 'customization.said.inViewMany', { n: used })] : [])].join(' ');
    toast.say(text, back('restore_field', { fieldDefId: field.fieldDefId }));
    // Its line has gone with the button: the keyboard stands on the line that took its place.
    window.setTimeout(() => {
      if (document.activeElement !== document.body) return;
      const lines = page.current?.querySelectorAll<HTMLElement>('.data-table-expand-toggle') ?? [];
      (lines[Math.min(at, lines.length - 1)] ?? addButton.current)?.focus();
    });
  };
  const restore = async (field: Pick<FieldDefDto, 'fieldDefId' | 'labelI18n'> & { filled?: number }) => {
    const done = await write('restore_field', { fieldDefId: field.fieldDefId });
    if ('refused' in done) return;
    openField({ fieldDefId: field.fieldDefId, archived: false });
    toast.say(t('customization.said.restored', { name: labelFor(done.body['fieldDef'] as FieldDefDto, locale) }), back('archive_field', { fieldDefId: field.fieldDefId }));
  };
  const confirm = async (field: CountedField) => {
    const done = await write('confirm_field', { fieldDefId: field.fieldDefId });
    // The engine has no way to make it a proposal again, so none is offered.
    if ('body' in done) toast.say(t(records === undefined ? 'customization.said.confirmedNone' : 'customization.said.confirmed', { name: labelFor(field, locale), records: onWord(t, entityKind, records ?? 0) }));
  };

  const exportList = () =>
    downloadCsv(
      `${t('customization.fields.title')} ${t(`customization.entity.${entityKind}`)}.csv`,
      csvText([
        [t('customization.fields.colLabel'), t('customization.fields.labelEn'), t('customization.fields.typeLabel'), t('customization.values.title'), t('customization.fields.required'), t('customization.values.filled'), t('customization.values.records')],
        ...list.rows.map((f) => [f.labelI18n['de-CH'], f.labelI18n['en'], t(`customization.fields.type.${f.type}`), (f.options ?? []).join(', '), t(f.required ? 'customization.fields.yes' : 'customization.fields.no'), f.filled ?? '', records ?? '']),
      ]),
    );

  if (workspaceId === null) return <NoWorkspaceState body={t('customization.noWorkspaceHint')} />;

  const total = known.reduce((n, k) => n + k.fields + k.drafts, 0);
  const narrowed = !onViews && here !== null && (query.trim() !== '' || list.view.activeCount > 0);
  const refused = kinds?.length === 0 || error?.error === 'permission_denied';
  const countOf = (kind: string) => {
    const k = known.find((x) => x.entityKind === kind);
    return k === undefined ? 0 : k.fields + k.drafts;
  };
  // The usual kinds, then every other one with a field, then a kind without one that is open, then the views. What the row has
  // no room for stands first in «Weitere»; no tab is ever cut in its word.
  const roomyKinds = [...usual, ...known.filter((k) => !isUsual(k.entityKind) && countOf(k.entityKind) > 0).map((k) => k.entityKind)];
  if (!onViews && !roomyKinds.includes(entityKind)) roomyKinds.push(entityKind);
  const wanted = [...roomyKinds.map((kind) => ({ id: kind, label: t(`customization.entity.${kind}`), count: countOf(kind) })), { id: VIEWS, label: t('customization.views.title') }];
  const ink = inkOf(TAB_WEIGHT);
  const furtherWidth = Math.ceil(ink(t('customization.further.word'))) + FURTHER_AIR;
  const shown = tabsThatFit(
    wanted.map((tab) => ({ id: tab.id, width: Math.ceil(ink('count' in tab && tab.count > 0 ? `${tab.label} ${tab.count}` : tab.label)) + TAB_AIR })),
    onViews ? VIEWS : entityKind,
    rowWidth === null ? null : rowWidth - furtherWidth,
  );
  const tabs = wanted.filter((tab) => shown.includes(tab.id));
  const aside = wanted.filter((tab) => !shown.includes(tab.id));
  const further = known.filter((k) => !wanted.some((tab) => tab.id === k.entityKind));
  const more: OverflowMenuItem[] = [
    ...(archived > 0 ? [{ key: 'archived', label: t(showArchived ? 'customization.fields.hideArchived' : 'customization.fields.showArchived', { n: archived }), onSelect: () => setShowArchived((s) => !s) }] : []),
    ...(list.rows.length > 0 ? [{ key: 'export', label: t('customization.fields.export'), onSelect: exportList }] : []),
  ];

  const header = (
    <SurfaceHeader
      title={t('customization.fields.title')}
      titleId={titleId}
      help={<SurfaceHelp surface="Customization" />}
      {...(onViews || kinds === null || refused ? {} : narrowed ? list.count : { count: total })}
      actions={
        refused ? undefined : (
          <>
            {!onViews && (
              <>
                <HeadSearch small label={t('customization.search.label')} value={query} onChange={setQuery} />
                {phone && <HeaderFilterButton view={list.view} />}
                {editable && here !== null && (
                  <button ref={addButton} type="button" className="btn btn--secondary own-add" aria-expanded={adding} onClick={() => setAdding((o) => !o)}>
                    <PlusGlyph size={16} />
                    {t('customization.fields.create')}
                  </button>
                )}
                {more.length > 0 && <OverflowMenu label={t('customization.fields.more')} items={more} />}
              </>
            )}
            <PageViewMenu keys={VIEW_KEYS} allHref="/my-settings?area=customization" />
          </>
        )
      }
    />
  );

  if (refused) {
    return (
      <section className="customization" aria-labelledby={titleId}>
        {header}
        <PermissionDenied body={t('customization.noRight')} />
      </section>
    );
  }

  return (
    <section ref={page} className="customization" aria-labelledby={titleId}>
      {header}
      <div className="own-tabs" ref={rowRef}>
        <Tabs
          label={t('customization.fields.title')}
          activeId={onViews ? VIEWS : entityKind}
          onChange={goTo}
          tabs={tabs}
          end={
            further.length + aside.length > 0 && (
              <PickerButton
                className="own-further"
                label={t('customization.further.label')}
                value=""
                onChange={goTo}
                searchLabel={t('customization.further.search')}
                searchPlaceholder={t('customization.further.search')}
                noMatchLabel={t('customization.further.none')}
                width={300}
                groups={[...(aside.length > 0 ? [{ key: 'here', label: t('customization.fields.title') }] : []), ...Object.keys(KIND_GROUPS).map((key) => ({ key, label: t(`customization.group.${key}`) }))]}
                options={[
                  ...aside.map((tab) => ({ id: tab.id, label: 'count' in tab && tab.count > 0 ? `${tab.label} ${tab.count}` : tab.label, group: 'here' })),
                  ...further.map((k) => ({ id: k.entityKind, label: t(`customization.entity.${k.entityKind}`), group: groupOf(k.entityKind), keywords: t(`customization.group.${groupOf(k.entityKind)}`) })),
                ]}
              >
                {t('customization.further.word')}
              </PickerButton>
            )
          }
        >
          {onViews ? (
            <SavedViews entityKind={viewsKind} kinds={kinds === null ? [viewsKind] : known.map((k) => k.entityKind)} onKind={setViewsKind} toast={toast} />
          ) : error !== null ? (
            <ErrorBanner
              error={error}
              context="read"
              onRetry={() => {
                setError(null);
                void readKinds();
                void readFields();
              }}
            />
          ) : (
            <div ref={listRef} className={phone ? 'own-list own-list--phone' : 'own-list'} data-room={room ? undefined : 'little'}>
              <DataTable<CountedField>
                key={entityKind}
                list={drawn}
                caption={`${t('customization.fields.title')}, ${t(`customization.entity.${entityKind}`)}`}
                loading={here === null}
                emptyState={<EmptyState title={isUsual(entityKind) ? t('customization.fields.empty', { on: t(`customization.on.${entityKind}.many`) }) : t('customization.fields.emptyKind', { kind: t(`customization.entity.${entityKind}`) })} hint="" action={editable && archived === 0 ? { label: t('customization.fields.create'), onClick: () => setAdding(true) } : undefined} />}
                {...(adding && editable
                  ? {
                      newRow: (
                        <NewFieldRow
                          key={entityKind}
                          entityKind={entityKind}
                          fields={every}
                          records={records}
                          askEnglish={create === 'all' || ownEnglish}
                          askKey={create === 'all'}
                          onCreate={add}
                          onOpen={(fieldDefId) => openField(every.find((f) => f.fieldDefId === fieldDefId) ?? { fieldDefId, archived: false })}
                          onRestore={(field) => void restore(field)}
                          onClose={() => {
                            setAdding(false);
                            addButton.current?.focus();
                          }}
                        />
                      ),
                    }
                  : {})}
                expand={{
                  label: (f) => labelFor(f, locale),
                  openKey,
                  onOpenChange: (key) => {
                    setOpenKey(key);
                    setFresh(null);
                  },
                  render: (f) => {
                    const stored = every.find((x) => x.fieldDefId === f.fieldDefId) ?? f;
                    const at = live.findIndex((x) => x.fieldDefId === f.fieldDefId);
                    return (
                      <FieldDetail
                        field={f}
                        stored={stored}
                        fields={every}
                        records={records}
                        before={at > 0 ? live[at - 1] : at < 0 ? live[live.length - 1] : undefined}
                        after={at >= 0 ? live[at + 1] : undefined}
                        editable={editable}
                        history={caps.can(CAP.manageSettings)}
                        ownEnglish={ownEnglish}
                        pending={pending[f.fieldDefId]}
                        busy={busy}
                        fresh={fresh === f.fieldDefId}
                        onChange={(patch, quiet) => change(stored, patch, quiet)}
                        onSave={() => {
                          const patch = pending[f.fieldDefId];
                          if (patch !== undefined) void store(stored, patch).then((no) => no === null && drop(f.fieldDefId));
                        }}
                        onDiscard={() => drop(f.fieldDefId)}
                        onArchive={() => void archive(stored)}
                        onRestore={(field) => void restore(field)}
                        onConfirm={() => void confirm(stored)}
                        onOpen={(fieldDefId) => openField(every.find((x) => x.fieldDefId === fieldDefId) ?? { fieldDefId, archived: false })}
                      />
                    );
                  },
                }}
              />
            </div>
          )}
        </Tabs>
      </div>
      {toast.toast}
    </section>
  );
}

const refusedBody = (body: Err | Record<string, unknown>): body is Err => body['ok'] === false;

function withKey<V>(all: Readonly<Record<string, V>>, key: string, value: V | undefined): Readonly<Record<string, V>> {
  const next = { ...all };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

export default Customization;
