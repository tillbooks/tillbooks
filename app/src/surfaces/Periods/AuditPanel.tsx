/**
 * A03 Audit-Log panel (Studio §6, US-A03.5): the tamper-evident, chronological trail plus its
 * chain-verification status.
 *
 * The chain status is glyph PLUS text (a verified check or a broken cross), never colour alone: it is
 * driven by the very `chainVerified` field `get_audit_log` returns, computed on every read (P5), so it
 * can never go stale. A broken chain renders a banner naming the first bad row (`brokenAtId`), never a
 * silent red badge. Both stay in view whatever the trail below them does.
 *
 * It is its own view of the page «Abschluss» (`?view=log`, G22 §11.6), reached through «Mehr», so nobody meets the log
 * who did not ask for it (K-25). The trail is the shared list (D311), newest first: its heads sort and filter by day,
 * object, action and person; the period above narrows the READ. With the heads off, object and action stand beside it as
 * choices of their own. Timestamps render through `formatDate`, the actor through `displayName` (K-38): never the raw
 * `user_1`.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { usePref } from '../../lib/prefs';
import { useT, useTStrict, formatDate } from '../../i18n';
import { displayName, type SeatMember } from '../../lib/displayName';
import { DateField } from '../../components/DateField';
import { EmptyState, NoWorkspaceState } from '../../components/states';
import { Field } from '../../components/Field';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Select } from '../../components/Select';
import { ChainVerifiedGlyph, ChainBrokenGlyph } from './glyphs';
import './Periods.css';
import { AUDIT_ACTIONS, AUDIT_ENTITY_KINDS } from './audit-vocabulary';

export interface AuditRow {
  id: string;
  entityKind: string;
  entityId: string;
  action: string;
  actor: string;
  at: string;
  /** D209: on an `approve_on_owner_word` row, the owner's words the agent approved the Vorschlag on. */
  ownerWord?: { quote: string; saidAt: string };
}

type PanelState =
  | { kind: 'loading' }
  | { kind: 'error'; error: Err }
  | { kind: 'noWorkspace' }
  | { kind: 'ok'; rows: AuditRow[]; chainVerified: boolean; brokenAtId?: string };

interface AuditFilters {
  entityKind: string;
  action: string;
  from: string;
  to: string;
}

const NO_ROWS: readonly AuditRow[] = [];
const auditKey = (row: AuditRow): string => row.id;

const NO_FILTERS: AuditFilters = { entityKind: '', action: '', from: '', to: '' };

/** The chain-verification badge: a check + label when verified, a cross + label when broken. */
function ChainBadge({ verified }: { verified: boolean }) {
  const t = useT();
  return (
    <span className={`audit-chain ${verified ? 'audit-chain-ok' : 'audit-chain-broken'}`}>
      {verified ? <ChainVerifiedGlyph /> : <ChainBrokenGlyph />}
      <span className="audit-chain-text">
        {verified ? t('audit.chainVerified') : t('audit.chainBroken')}
      </span>
    </span>
  );
}

/** The roster `displayName` names seats from. A courtesy read: without it a seat still gets a word. */
function useSeatRoster(): readonly SeatMember[] {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [members, setMembers] = useState<readonly SeatMember[]>([]);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('list_members', { workspaceId }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const rows = (body as unknown as { members?: readonly SeatMember[] }).members;
      setMembers(Array.isArray(rows) ? rows : []);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return members;
}

export function AuditPanel() {
  const t = useT();
  // Kind and action come off the wire, so they resolve strictly: an untranslated value throws in dev
  // rather than rendering `audit.action.create` at a user.
  const tStrict = useTStrict();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const members = useSeatRoster();

  const [state, setState] = useState<PanelState>({ kind: 'loading' });
  const [filters, setFilters] = useState<AuditFilters>(NO_FILTERS);

  // Newest first: the chain is stored oldest first, and the person opening "Verlauf" wants the latest
  // change on top. The order of the READ, and so the chain it verifies, is untouched.
  const newestFirst = useMemo(() => (state.kind === 'ok' ? [...state.rows].reverse() : NO_ROWS), [state]);

  // The trail columns. Every value is read VERBATIM off `get_audit_log`: the timestamp through the
  // shared `formatDate`, the kind and action through the strict catalogue, the actor as a name (K-38).
  const columns = useMemo<TableColumn<AuditRow>[]>(
    () => [
      { key: 'at', header: t('audit.col.at'), kind: 'date', value: (row) => row.at, render: (row) => <span className="audit-num">{formatDate(row.at)}</span> },
      { key: 'entity', name: true, header: t('audit.col.entity'), kind: 'category', value: (row) => tStrict(`audit.entityKind.${row.entityKind}`) },
      {
        key: 'action',
        header: t('audit.col.action'),
        kind: 'category',
        value: (row) => tStrict(`audit.action.${row.action}`),
        render: (row) =>
          row.ownerWord !== undefined ? (
            <>
              {tStrict(`audit.action.${row.action}`)}
              {/* D209: the owner's words, verbatim; the whole quote and when it was said on hover. */}
              <span className="audit-owner-word" title={`${t('audit.ownerWord', { quote: row.ownerWord.quote })}, ${formatDate(row.ownerWord.saidAt)}`}>
                {t('audit.ownerWord', { quote: row.ownerWord.quote })}
              </span>
            </>
          ) : (
            tStrict(`audit.action.${row.action}`)
          ),
      },
      { key: 'actor', header: t('audit.col.actor'), kind: 'category', value: (row) => displayName(row.actor, members, t).label },
    ],
    [t, tStrict, members],
  );
  // The action choice stands only while the heads are off: the action column's funnel says the same.
  const keep = useCallback((row: AuditRow) => filters.action === '' || row.action === filters.action, [filters.action]);
  const [headsPref] = usePref<string>('tables.header_filter');
  const headsOff = headsPref === 'off';
  const list = useTableList<AuditRow>({
    id: 'audit.trail',
    name: t('audit.title'),
    columns,
    rows: newestFirst,
    rowKey: auditKey,
    loads: 'all',
    ...(headsOff ? { keep } : {}),
    defaultSort: { key: 'at', dir: 'desc' },
  });
  const entityKind = headsOff ? filters.entityKind : '';

  // Object and period narrow the READ (the engine filters them).
  const load = useCallback(
    async (entityKind: string, from: string, to: string) => {
      if (workspaceId === null) {
        setState({ kind: 'noWorkspace' });
        return;
      }
      setState({ kind: 'loading' });
      const input: Record<string, unknown> = { workspaceId };
      if (entityKind !== '') input.entityKind = entityKind;
      if (from !== '') input.from = from;
      if (to !== '') input.to = to;
      const { body } = await client.call('get_audit_log', input);
      if (isErr(body)) {
        setState({ kind: 'error', error: body });
        return;
      }
      setState({
        kind: 'ok',
        rows: (body.rows as AuditRow[]) ?? [],
        chainVerified: body.chainVerified !== false,
        brokenAtId: body.brokenAtId as string | undefined,
      });
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void load(entityKind, filters.from, filters.to);
  }, [load, entityKind, filters.from, filters.to]);

  const refetch = useCallback(
    () => void load(entityKind, filters.from, filters.to),
    [load, entityKind, filters.from, filters.to],
  );

  const setFilter = (patch: Partial<AuditFilters>) => setFilters((current) => ({ ...current, ...patch }));
  const filterActive = (headsOff && (filters.entityKind !== '' || filters.action !== '')) || filters.from !== '' || filters.to !== '';
  const noneFound = (
    <EmptyState
      title={t('audit.emptyFiltered')}
      hint={t('audit.emptyFilteredHint')}
      filtered={{
        onClear: () => {
          setFilter(NO_FILTERS);
          list.view.clearAll();
        },
      }}
    />
  );

  return (
    <section className="audit-panel panel" aria-label={t('audit.title')}>
      <div className="audit-head">
        {state.kind === 'ok' && <ChainBadge verified={state.chainVerified} />}
        {/* The read is announced while it runs, whether or not the trail is open. */}
        {state.kind === 'loading' && (
          <span role="status" aria-busy="true" className="visually-hidden">
            {t('audit.loading')}
          </span>
        )}
      </div>

      {state.kind === 'ok' && !state.chainVerified && (
        <div className="audit-broken-banner" role="alert">
          <ChainBrokenGlyph size={20} />
          <p className="audit-broken-text">
            {state.brokenAtId !== undefined
              ? t('audit.chainBrokenDetail', { id: state.brokenAtId })
              : t('audit.chainBrokenStructural')}
          </p>
        </div>
      )}

      {/* A null workspace is not an empty log. Reporting it as `ok` with no rows said "nothing has
          happened yet", which is a different and untrue claim, and offered no way out. */}
      {state.kind === 'noWorkspace' ? (
        <NoWorkspaceState body={t('period.noWorkspaceHint')} />
      ) : (
        <>
            <div className="audit-body">
              <div className="audit-controls" role="search" aria-label={t('audit.filters')}>
                {headsOff && (
                  <>
                  <div className="period-field">
                    {t('audit.filterEntity')}
                    <Select
                      value={filters.entityKind}
                      onChange={(value) => setFilter({ entityKind: value })}
                      options={[
                        { value: '', label: t('audit.filterAll') },
                        ...AUDIT_ENTITY_KINDS.map((k) => ({ value: k, label: tStrict(`audit.entityKind.${k}`) })),
                      ]}
                      ariaLabel={t('audit.filterEntity')}
                    />
                  </div>
                  <div className="period-field">
                    {t('audit.filterAction')}
                    <Select
                      value={filters.action}
                      onChange={(value) => setFilter({ action: value })}
                      options={[
                        { value: '', label: t('audit.filterAll') },
                        ...AUDIT_ACTIONS.map((a) => ({ value: a, label: tStrict(`audit.action.${a}`) })),
                      ]}
                      ariaLabel={t('audit.filterAction')}
                    />
                  </div>
                  </>
                )}
                <Field label={t('audit.filterFrom')} className="period-field">
                  <DateField value={filters.from || null} onChange={(iso) => setFilter({ from: iso ?? '' })} />
                </Field>
                <Field label={t('audit.filterTo')} className="period-field">
                  <DateField value={filters.to || null} onChange={(iso) => setFilter({ to: iso ?? '' })} />
                </Field>
              </div>

              <DataTable
                list={list}
                caption={t('audit.title')}
                loading={state.kind === 'loading'}
                error={state.kind === 'error' ? state.error : undefined}
                onRetry={refetch}
                skeletonRows={4}
                emptyState={filterActive ? noneFound : <EmptyState title={t('audit.empty')} hint={t('audit.emptyHint')} />}
                noMatch={filterActive ? noneFound : undefined}
              />
            </div>
        </>
      )}
    </section>
  );
}

export default AuditPanel;
