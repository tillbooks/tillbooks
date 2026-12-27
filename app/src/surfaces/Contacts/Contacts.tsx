/**
 * Contacts, the customer/vendor master-data surface (A09 §6), EXTENDED into C00's CRM spine.
 *
 * A09 shipped a searchable list with a role filter, a create/edit overlay and a soft archive. C00
 * deepens the SAME route rather than adding a screen (the bar for a new route is not met: contacts
 * already have a list surface). What it adds:
 *
 *   a kind filter (Firma / Person) and segment filter chips over `list_contacts`;
 *   a detail drawer with Stammdaten / Verlauf / Finanzen, the Verlauf tab being the OP5 timeline;
 *   multi-select plus a Zusammenführen toolbar action opening the survivor/diff modal;
 *   an Importieren toolbar action with the duplicate-review step.
 *
 * Still the five canonical states off the shared F1 primitives, and still no delete verb: master data
 * referenced by issued documents must survive, so archive remains the only removal (spec §6b, fixed).
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2, 2026-08-23)
 *
 * The contact list is the shared table (D311: `useTableList` with `DataTable`): every row is read, the heads sort and
 * filter them, a person chooses the columns, and the merge takes the ticked rows a filter leaves. The page header is `SurfaceHeader` and the search/filter row is `FilterBar`.
 * Round 2 (D137): the row opens the drawer (K-21), so the whole row is the control, named by the
 * contact, and every other verb (Bearbeiten, Archivieren) sits behind the one trailing overflow
 * rather than a button plus an overflow holding a single item. The merge ticks are DataTable's
 * `selection` (a 32px check cell and the selection pill on every cell, K-14/K-24), the segment
 * filter is the funnel of its column, and QR readiness and the archived marker are `Status` words (K-22).
 * The detail view is the shared `DetailDrawer` (see `ContactDrawer.tsx`), the create/edit overlay a
 * `DetailDrawer` too (see `ContactEditor.tsx`), and the merge/import overlays are the shared `Modal`
 * (see `MergeModal.tsx` / `ImportModal.tsx`). The per-surface CSS that duplicated the list table, the
 * controls row, the page header and the drawer/modal scrims is gone; what remains in `Contacts.css`
 * is genuinely CRM-specific: the kind/role glyph cells, the segment/filter chips, the merge bulk bar,
 * the drawer tab strip, the timeline, the portal panels, the merge diff and the import review.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useAddressState } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { DataTable } from '../../components/DataTable';
import { moreOf, SetFacets, TableGear, useJustAdded, useTableList, useTablePick, type TableColumn } from '../../components/TableList';
import { useCan, CAP } from '../../lib/capabilities';
import { paymentTermsRuleOf, type PaymentTermsRule } from '../../lib/paymentTerms';
import {
  EmptyState,
  ErrorBanner,
  NoWorkspaceState,
  PermissionDenied,
} from '../../components/states';
import { IconButton } from '../../components/IconButton';
import { Status } from '../../components/Status';
import type { Err } from '../../lib/client';
import { ContactEditor } from './ContactEditor';
import { useKeptEdits } from './keptEdits';
import { ContactDrawer } from './ContactDrawer';
import { MergeModal } from './MergeModal';
import { ImportModal } from './ImportModal';
import { DecisionToast, type ToastState } from '../Agent/DecisionToast';
import { KindGlyph, RoleGlyph } from './glyphs';
import {
  CONTACT_KINDS,
  PARTY_ROLES,
  addressOf,
  allSegments,
  isQrReady,
  kindOf,
  matchesSearch,
  tagsOf,
  type Contact,
  type ContactKind,
  type PartyRole,
} from './model';

type EditorState = { mode: 'create' } | { mode: 'edit'; contact: Contact } | null;
type RoleFilter = PartyRole | 'all';
type KindFilter = ContactKind | 'all';

const contactKey = (contact: Contact): string => contact.id;
const CUSTOM_FIELDS = { entityKind: 'contact' };

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function Contacts() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  /**
   * THE PADLOCK, and the pattern is the one five shipped surfaces already keep: a write affordance the
   * actor cannot use is not rendered, rather than rendered and then refused by the engine
   * (`app/src/lib/capabilities.ts`, and Customization.tsx's `canManageFields ? … : null`).
   *
   * Since the F5 retrofit there are TWO booleans, because the engine gates two rights. The ordinary
   * writes (create, edit, archive, import) gate on `manage_master_data`. Merge is the elevated,
   * destructive-adjacent act and the engine requires BOTH `manage_master_data` AND `contacts.merge`
   * (the ALL-OF in `actionCapabilities.ts`), so the merge affordances, the selection checkboxes
   * included, render only when both are held: a checkbox whose only consumer is hidden selects for
   * nothing.
   *
   * `useCan` returns TRUE while `whoami` is unresolved, deliberately: this is a courtesy gate and the
   * engine is the real one. Failing closed here would grey out a working ledger over a transient read.
   */
  const canManage = useCan(CAP.manageMasterData);
  const canMergeContacts = useCan(CAP.contactsMerge) && canManage;

  const [contacts, setContacts] = useState<Contact[]>([]);
  // The currency the BOOKS are kept in (`workspace.base_currency`, via `get_company_profile`), which
  // is a SETTING and not a synonym for CHF. It preselects the currency for a NEW contact: the editor
  // sends `defaultCurrency` on every write, so a preselected CHF seeded francs into every contact a
  // EUR-based workspace created without touching the picker, and every document raised against that
  // party then inherited the wrong unit. `createContact` resolves an unnamed currency to
  // `baseCurrencyOf(ctx)`, and this is the GUI agreeing with it rather than overriding it.
  //
  // The initial value is the overwhelmingly common one and is replaced by the engine's answer, never
  // trusted over it. A failed profile read leaves it standing rather than blocking the list: the
  // contacts are the surface's job, and the engine still owns what a write records.
  const [baseCurrency, setBaseCurrency] = useState('CHF');
  /**
   * D163: the workspace default Zahlungsfrist the editor's empty terms field stands for ("Standard
   * (30 Tage)"). `undefined` while it is not known: before the first read, after a failed read, and
   * from the moment the workspace changes, so one workspace's Standard is never shown in another.
   */
  const [workspaceTermsDays, setWorkspaceTermsDays] = useState<number | null | undefined>(undefined);
  const [workspaceTermsRule, setWorkspaceTermsRule] = useState<PaymentTermsRule>('days');
  /** The newest load: an answer to an older one (another workspace, an older filter) is dropped. */
  const loadSeq = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);
  const [denied, setDenied] = useState(false);

  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [segmentFilter, setSegmentFilter] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const [editor, setEditor] = useState<EditorState>(null);
  // The open contact is the address's `?contact=`: a link opens it, and «Zurück» from elsewhere finds it open again.
  const [params, setAddress] = useAddressState();
  const openId = params.get('contact');
  const setOpenId = useCallback((id: string | null) => setAddress({ contact: id, tab: null }), [setAddress]);
  // A linked contact the list does not hold (archived, or outside the filter) is read by itself.
  const [linked, setLinked] = useState<Contact | null>(null);
  const detail = openId === null ? null : (contacts.find((c) => c.id === openId) ?? (linked?.id === openId ? linked : null));
  const [rowError, setRowError] = useState<Err | null>(null);

  // C00 merge (US-C00.4): the ids ticked for a merge. Exactly two are required, and the toolbar says
  // so inline rather than offering an action that refuses.
  const [selected, setSelected] = useState<string[]>([]);
  const [merging, setMerging] = useState(false);
  const [importing, setImporting] = useState(false);
  // What an import did, in one line on the page after its window closed (the picked page's toast).
  const [said, setSaid] = useState<ToastState | null>(null);
  const saidSeq = useRef(0);
  const say = useCallback((message: string, tone: ToastState['tone'] = 'success') => setSaid({ id: (saidSeq.current += 1), tone, message }), []);
  const saidDone = useCallback(() => setSaid(null), []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setDenied(false);

    const [resp, profileResp] = await Promise.all([
      client.call('list_contacts', {
        workspaceId,
        includeArchived: showArchived,
        partyRole: roleFilter === 'all' ? undefined : roleFilter,
        // The kind and segment filters are engine-side (`list_contacts` accepts both), so a segment
        // is a read model over the whole tenant rather than a filter over whatever this page loaded.
        kind: kindFilter === 'all' ? undefined : kindFilter,
        segment: segmentFilter ?? undefined,
      }),
      client.call('get_company_profile', { workspaceId }),
    ]);
    // A newer load (a workspace switch, a filter change) overtook this one: its answer speaks nowhere.
    if (seq !== loadSeq.current) return;

    if (isErr(resp.body)) {
      if (resp.body.error === 'permission_denied' || resp.status === 403) {
        setDenied(true);
      } else {
        setError(resp.body);
      }
      setLoading(false);
      return;
    }

    setContacts(asArray<Contact>(resp.body.contacts));
    // The profile answers `{ok, profile: {...}}`: the wrapper, not the profile itself. Reading
    // `body.baseCurrency` here would be the assumed-shape bug family again (several Studio defects
    // have shipped from a key the engine never sent), so the value is taken one level down and only
    // when it is a real code.
    if (!isErr(profileResp.body)) {
      const profile = profileResp.body.profile as
        | { baseCurrency?: string | null; defaultPaymentTermsDays?: number | null; defaultPaymentTermsRule?: string }
        | undefined;
      const base = profile?.baseCurrency ?? null;
      if (base !== null && base !== '') setBaseCurrency(base);
      const terms = profile?.defaultPaymentTermsDays;
      setWorkspaceTermsDays(typeof terms === 'number' && Number.isSafeInteger(terms) && terms >= 0 ? terms : null);
      setWorkspaceTermsRule(paymentTermsRuleOf(profile?.defaultPaymentTermsRule));
    } else {
      setWorkspaceTermsDays(undefined);
    }
    setLoading(false);
  }, [client, workspaceId, showArchived, roleFilter, kindFilter, segmentFilter]);
  // The answer to a save may come when the page shows another company or another filter: what it shows by then is read, or nothing.
  const shownNow = useRef({ workspaceId, load });
  shownNow.current = { workspaceId, load };
  const savedIn = (company: string | null) => {
    if (shownNow.current.workspaceId === company) void shownNow.current.load();
  };

  useEffect(() => {
    void load();
  }, [load]);

  // A new contact opened: what was said about the last one is over. Closed: the next opening reads it again.
  useEffect(() => {
    if (openId === null) setLinked(null);
    else setRowError(null);
  }, [openId]);

  const missing = openId !== null && detail === null && !loading && !denied && error === null;
  useEffect(() => {
    if (!missing || workspaceId === null || openId === null) return undefined;
    let live = true;
    void client.call('get_contact', { workspaceId, contactId: openId }).then((resp) => {
      if (!live) return;
      if (!isErr(resp.body)) {
        const found = resp.body.contact as unknown as Contact;
        setLinked(found);
        // A contact merged into another one answers as that one.
        if (found.id !== openId) setOpenId(found.id);
        return;
      }
      // The shared sentence for `not_found` speaks of a booking.
      setRowError(isErr(resp.body) && resp.body.error !== 'not_found' ? resp.body : { ok: false, error: 'contact_not_found' });
      setOpenId(null);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, openId, missing, setOpenId]);

  // A workspace switch does not remount this surface, so everything that belongs to the OLD workspace
  // goes here: an open editor or drawer (its Standard-Zahlungsfrist and its contact are the old
  // workspace's), the merge selection, and the known Standard itself until the new read answers.
  const shownWorkspace = useRef(workspaceId);
  useEffect(() => {
    const before = shownWorkspace.current;
    if (before === workspaceId) return;
    shownWorkspace.current = workspaceId;
    // The first company known is no switch: the contact a link names is still to be opened.
    if (before === null) return;
    setEditor(null);
    setLinked(null);
    setRowError(null);
    setOpenId(null);
    setSelected([]);
    setWorkspaceTermsDays(undefined);
  }, [workspaceId, setOpenId]);

  // The chips offer the segments that actually exist on the loaded rows, so the filter can never
  // offer a segment nothing carries.
  const segments = useMemo(() => allSegments(contacts), [contacts]);

  const keptEdits = useKeptEdits(workspaceId, loading ? null : contacts, editor !== null);

  /** The one asked for last, until another form, drawer or dialog opens or closes: a late answer never replaces what somebody is typing in. */
  const editAsked = useRef<object | null>(null);
  useEffect(() => {
    editAsked.current = null;
  }, [editor, openId, merging, importing]);

  /** The editor starts from what the books say now, not from a row the list read a while ago. */
  async function edit(contact: Contact) {
    setRowError(null);
    const asked = {};
    editAsked.current = asked;
    const { body } = await client.call('get_contact', { workspaceId, contactId: contact.id });
    if (shownWorkspace.current !== workspaceId || editAsked.current !== asked) return;
    setOpenId(null);
    // A read that failed keeps nobody from typing: the save compares anyway.
    if (isErr(body)) return setEditor({ mode: 'edit', contact });
    if (body.erased === true) return setRowError({ ok: false, error: 'contact_erased' });
    const now = body.contact as unknown as Contact;
    if (now.id !== contact.id) {
      // Merged meanwhile: the list is read again, and what was typed for this one goes to the one that stayed.
      void load();
      return setOpenId(now.id);
    }
    setEditor({ mode: 'edit', contact: now });
  }

  async function archiveContact(contact: Contact) {
    setRowError(null);
    const resp = await client.call('archive_contact', {
      workspaceId,
      contactId: contact.id,
    });
    if (isErr(resp.body)) setRowError(resp.body);
    else void load();
  }

  async function restoreContact(contact: Contact) {
    setRowError(null);
    const resp = await client.call('unarchive_contact', { workspaceId, contactId: contact.id });
    if (isErr(resp.body)) setRowError(resp.body);
    else void load();
  }

  function afterMutation() {
    setSelected([]);
    setOpenId(null);
    void load();
  }

  const clearFilters = () => {
    setSearch('');
    setRoleFilter('all');
    setKindFilter('all');
    setSegmentFilter(null);
  };

  const columns = useMemo<TableColumn<Contact>[]>(
    () => [
      {
        key: 'type',
        header: t('contact.col.type'),
        kind: 'category',
        // Role and kind in one word each: a funnel entry is one of the pairs, so both can be asked at once.
        value: (c) => `${t(`contact.role.${c.partyRole}`)}, ${t(`contact.kind.${kindOf(c)}`)}`,
        // Role AND kind, glyph plus a screen-reader label: a party fact is never signalled by glyph or
        // colour alone (WCAG 2.2 AA). The `title` carries the same word for a pointer hover.
        render: (c) => {
          const kind = kindOf(c);
          return (
            <span className="ct-typecell">
              <span className="ct-role" title={t(`contact.role.${c.partyRole}`)}>
                <RoleGlyph role={c.partyRole} aria-hidden="true" />
                <span className="visually-hidden">{t(`contact.role.${c.partyRole}`)}</span>
              </span>
              <span className="ct-kind" title={t(`contact.kind.${kind}`)}>
                <KindGlyph kind={kind} aria-hidden="true" />
                <span className="visually-hidden">{t(`contact.kind.${kind}`)}</span>
              </span>
            </span>
          );
        },
      },
      {
        key: 'name',
        header: t('contact.name'),
        // The leading cell of a row that opens the drawer (K-21): the name in the text ink, the row's
        // hover fill as the affordance. An archived contact says so in words beside its name (K-22).
        name: true,
        fill: true,
        filterable: false,
        render: (c) => (
          <span className="ct-namecell">
            {c.name}
            {c.archived === true && <Status kind="inactive" label={t('contact.archived')} />}
          </span>
        ),
      },
      {
        key: 'city',
        header: t('contact.city'),
        value: (c) => addressOf(c as unknown as Record<string, unknown>).city ?? '',
        render: (c) => <span className="ct-cell-dim">{addressOf(c as unknown as Record<string, unknown>).city ?? ''}</span>,
      },
      {
        key: 'vat',
        header: t('contact.vatNumber'),
        value: (c) => c.vatNumber ?? '',
        // A VAT number is not money, so it left-aligns like text, but it reads with tabular figures so
        // the digit columns line up (the shared `.t-num` class).
        render: (c) => <span className="ct-cell-dim t-num">{c.vatNumber ?? ''}</span>,
      },
      {
        key: 'segments',
        header: t('contact.segmentsTitle'),
        kind: 'category',
        // Every segment of the row, not only the two the cell draws.
        value: (c) => tagsOf(c, 'segments'),
        render: (c) => {
          const segs = tagsOf(c, 'segments');
          if (segs.length === 0) return null;
          return (
            <span className="ct-row-segments">
              {segs.slice(0, 2).map((s) => (
                <span key={s} className="ct-chip">
                  {s}
                </span>
              ))}
            </span>
          );
        },
      },
      {
        key: 'qr',
        header: t('contact.col.qr'),
        kind: 'status',
        value: (c) => t(isQrReady(c) ? 'contact.qrReady' : 'contact.needsStructuredAddress'),
        // A state, so the one Status word (K-22): a check when the structured address is complete, the
        // attention glyph when an invoice to this contact cannot carry a QR slip yet.
        render: (c) =>
          isQrReady(c) ? (
            <Status kind="success" label={t('contact.qrReady')} />
          ) : (
            <Status kind="warn" label={t('contact.needsStructuredAddress')} />
          ),
      },
    ],
    [t],
  );
  const keep = useCallback((contact: Contact) => matchesSearch(contact, search), [search]);
  const list = useTableList<Contact>({ id: 'contacts', columns, rows: contacts, rowKey: contactKey, loads: 'all', keep, customFields: CUSTOM_FIELDS });
  // The contact just made is seen: a filter of the heads kept from another day does not hide it.
  const added = useJustAdded(list);
  // The merge takes the ticked rows the search and the filters leave, never one out of sight.
  const pick = useTablePick(list, {
    label: (c) => t('contact.merge.select', { name: c.name }),
    allLabel: t('contact.col.select'),
    ticked: selected,
    onTicked: (keys) => setSelected([...keys]),
  });

  // The header is the one block every state shares, so it is rendered once here and reused by the
  // early returns below rather than copy-pasted into each of them (SurfaceHeader, D118 B2).
  const header = (actions?: ReactNode, count?: { count: number; countOf: number }) => (
    <SurfaceHeader
      title={t('contact.title')}
      {...count}
      help={<SurfaceHelp surface="Contacts" />}
      actions={actions}
    />
  );

  // The form stands in every state of the page, by its key the same one: a list that loads again, or fails to, takes nothing away
  // from who is typing.
  const form = editor !== null && workspaceId !== null && (
    <ContactEditor
      key={editor.mode === 'edit' ? editor.contact.id : 'new'}
      mode={editor.mode}
      workspaceId={workspaceId}
      contact={editor.mode === 'edit' ? editor.contact : undefined}
      contacts={contacts}
      baseCurrency={baseCurrency}
      workspaceTermsDays={workspaceTermsDays}
      workspaceTermsRule={workspaceTermsRule}
      onClose={() => setEditor(null)}
      onSaved={(createdId) => {
        added(createdId);
        savedIn(workspaceId);
      }}
    />
  );

  // No workspace: a setup-first empty state, never a ctx call with a blank tenant.
  if (workspaceId === null) {
    return (
      <div className="contacts">
        {header()}
        <NoWorkspaceState body={t('contact.noWorkspaceHint')} />
      </div>
    );
  }

  // Keyed, and drawn while the list reads again too: a reread of the list must not start the window over. The line that
  // says what the import did outlives the window, so it is drawn beside it.
  const importWindow = (
    <>
      {importing && workspaceId !== null && (
        <ImportModal key="import" workspaceId={workspaceId} onClose={() => setImporting(false)} onImported={() => void load()} onSay={say} />
      )}
      {(importing || said !== null) && <DecisionToast toast={said} onDone={saidDone} />}
    </>
  );

  if (denied) {
    return (
      <div className="contacts">
        {header()}
        <PermissionDenied />
        {form}
      </div>
    );
  }

  // While the list is read, or after it failed, nobody knows that it is empty.
  const hasContacts = contacts.length > 0 || loading || error !== null;
  const settled = !loading && error === null;
  // Role, kind and segment have their funnel in the heads. With the heads' filters off they are facets again, asked of
  // the engine; the archived contacts are another question to the engine and stay one either way.
  const facets: FilterFacet[] = [
    {
      key: 'role',
      label: t('contact.partyRole'),
      options: PARTY_ROLES.map((role) => ({ value: role, label: t(`contact.role.${role}`) })),
      value: roleFilter === 'all' ? null : roleFilter,
      onChange: (value) => setRoleFilter(value === null ? 'all' : (value as RoleFilter)),
    },
    // C00's kind axis, beside A09's role axis: the two are orthogonal facts about one row.
    {
      key: 'kind',
      label: t('contact.kindLabel'),
      options: CONTACT_KINDS.map((kind) => ({ value: kind, label: t(`contact.kind.${kind}`) })),
      value: kindFilter === 'all' ? null : kindFilter,
      onChange: (value) => setKindFilter(value === null ? 'all' : (value as KindFilter)),
    },
    ...(segments.length > 0 || segmentFilter !== null
      ? [
          {
            key: 'segment',
            label: t('contact.segmentsTitle'),
            options: (segmentFilter !== null && !segments.includes(segmentFilter) ? [...segments, segmentFilter] : segments).map(
              (segment) => ({ value: segment, label: segment }),
            ),
            value: segmentFilter,
            onChange: setSegmentFilter,
          } satisfies FilterFacet,
        ]
      : []),
    {
      key: 'archived',
      label: t('contact.showArchived'),
      options: [{ value: '1', label: t('contact.showArchived') }],
      value: showArchived ? '1' : null,
      onChange: (value) => setShowArchived(value !== null),
    },
  ];
  const offered = list.view.enabled ? facets.filter((f) => f.key === 'archived' || f.value !== null) : facets;
  const more = list.view.enabled ? moreOf(offered) : [];
  const canMerge = pick.rows.length === 2;

  // The import icon stands for everybody (the owner's pick of 25.12.2026): without `manage_master_data` the window
  // opens and reads the file, and its main button is locked with the padlock and the words why. The engine refuses.
  const createButton = (
    <>
      <IconButton icon="import" context={t('contact.action.importContext')} onClick={() => setImporting(true)} />
      {canManage && (
        <button type="button" className="btn btn--primary" onClick={() => setEditor({ mode: 'create' })}>
          {t('contact.new')}
        </button>
      )}
    </>
  );

  // An empty FILTER result offers clear-filter, never a wall and never a create (K-33). The list has
  // contacts; the filters are what is hiding them, so the way out is to drop them. DataTable renders
  // it when nothing matches.
  const noMatchState = (
    <EmptyState
      title={t('contact.noMatch')}
      hint={t('contact.noMatchHint')}
      filtered={{ onClear: clearFilters, clearLabel: t('contact.clearSearch') }}
    />
  );


  return (
    <div className="contacts">
      {header(
        settled ? (
          <>
            <TableGear />
            {createButton}
          </>
        ) : undefined,
        settled && hasContacts ? list.count : undefined,
      )}

      {rowError !== null && <ErrorBanner error={rowError} />}
      {keptEdits.erased && <Status kind="warn" label={t('shell.kept.erased')} />}

      {!hasContacts ? (
        <EmptyState
          title={t('contact.empty')}
          hint={t('contact.emptyHint')}
          /* The empty state's CTA is the same write: offering it to an actor who cannot create would
             be the shown-then-rejected shape on the one screen that has nothing else on it. */
          {...(canManage
            ? { action: { label: t('contact.new'), onClick: () => setEditor({ mode: 'create' }) } }
            : {})}
        />
      ) : (
        <>
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('contact.search')}
            searchPlaceholder={t('contact.search')}
            onClear={clearFilters}
            clearLabel={t('contact.clearSearch')}
            facets={list.view.enabled ? [] : offered}
          >
            {list.view.enabled && <SetFacets facets={offered} />}
          </FilterBar>

          {/* The merge toolbar, present only once something is selected, so it never occupies space
              it has no use for. D15: the disabled action states its own precondition inline. Gated
              with the row checkboxes rather than separately: a selection whose only consumer is
              hidden is a dead end, and the canon forbids those. */}
          {canMergeContacts && selected.length > 0 && !loading && (
            <div className="ct-bulkbar" role="group" aria-label={t('contact.merge.toolbar')}>
              <span className="ct-bulk-count">
                {t('contact.merge.selected', { n: String(pick.rows.length) })}
              </span>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={!canMerge}
                onClick={() => setMerging(true)}
              >
                {t('contact.action.merge')}
              </button>
              {!canMerge && <span className="ct-field-hint">{t('contact.merge.needTwo')}</span>}
              <button type="button" className="btn btn--ghost btn--sm" onClick={pick.clear}>
                {t('contact.merge.clearSelection')}
              </button>
            </div>
          )}

          <DataTable
            list={list}
            moreFilters={more}
            caption={t('contact.title')}
            loading={loading}
            {...(error !== null ? { error } : {})}
            onRetry={() => void load()}
            skeletonRows={6}
            emptyState={noMatchState}
            noMatch={list.view.activeCount === 0 ? noMatchState : undefined}
            onRowClick={(c) => setOpenId(c.id)}
            rowLabel={(c) => c.name}
            // D15/C2 and K-21: every verb but opening sits behind ONE overflow. An archived row offers the way back
            // where the others offer Archivieren.
            rowActions={
              canManage
                ? (c) => [
                    { key: 'edit', label: t('contact.edit'), onSelect: () => void edit(c) },
                    ...(c.archived === true
                      ? [{ key: 'restore', label: t('contact.restore'), onSelect: () => void restoreContact(c) }]
                      : [{ key: 'archive', label: t('contact.archive'), onSelect: () => void archiveContact(c) }]),
                  ]
                : undefined
            }
            rowActionsLabel={(c) => t('contact.rowActions', { name: c.name })}
            // The merge ticks, present only when the actor holds the elevated pair: a selection whose
            // only consumer is hidden selects for nothing.
            {...(canMergeContacts ? { pick } : {})}
            rowClassName={(c) => (c.archived === true ? 'contacts-row--archived' : undefined)}
          />
        </>
      )}

      {form}

      {detail !== null && editor === null && settled && (
        <ContactDrawer
          contact={detail}
          workspaceId={workspaceId}
          contacts={contacts}
          // `&tab=finance`: a link from a bill opens the contact on its open amounts.
          initialTab={params.get('tab') === 'finance' ? 'finance' : 'master'}
          onClose={() => setOpenId(null)}
          onEdit={() => void edit(detail)}
          unsaved={keptEdits.waiting.has(detail.id)}
          onChanged={afterMutation}
        />
      )}

      {merging && canMerge && settled && (
        <MergeModal
          // In the order they were ticked, whatever the list is sorted by: the first one is offered as the one that stays.
          pair={[...pick.rows].sort((a, b) => selected.indexOf(a.id) - selected.indexOf(b.id)) as [Contact, Contact]}
          workspaceId={workspaceId}
          onClose={() => setMerging(false)}
          onMerged={afterMutation}
        />
      )}

      {importWindow}
    </div>
  );
}
