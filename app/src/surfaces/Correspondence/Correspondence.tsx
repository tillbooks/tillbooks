/**
 * E04, Korrespondenz (`/correspondence`): the cross-contact review queue over the local mail index.
 *
 * WHY IT IS A ROUTE OF ITS OWN (spec §6, bar deliberately high): the queue's whole value is being
 * CROSS-contact and CROSS-thread. No existing surface can host "everything I need to answer this
 * morning" without misfiling it: the Kontakte list is per-contact, the drawer is one relationship,
 * the Files tree is files. Everything contact-scoped rides the C00 drawer (the timeline union);
 * the account panel lives HERE because its empty state is the connect affordance (D89: there is
 * no Einstellungen surface).
 *
 * THE HONESTY LINES, stated where they render: connecting asks for NO password because none
 * exists to ask for (TILL reads a file another app already wrote), and a finished draft lands in
 * the mail client's own Drafts folder where the human reviews and sends it: TILL has no send
 * verb. Direction and state are glyph + label, never colour alone (WCAG 2.2 AA); a stale message
 * says so in words.
 *
 * THE PERMISSION GATES HERE ARE A CONVENIENCE AND NOT THE ENFORCEMENT (the standing Studio rule):
 * `whoami` is the one source, it fails open, and the engine is the real gate. Connect and the
 * label control render only with `mail.write`; reading and applying a saved view rides plain
 * `mail.read`.
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate, formatMoney } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { DataTable, type DataTableGroup } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { ActionFeedback } from '../../components/ActionFeedback';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Status } from '../../components/Status';
import { PageExplain } from '../../components/PageExplain';
import './Correspondence.css';
import { bookDayOf } from '../../lib/bookDay';

/**
 * `mail_store_busy` with reason `mail_client_unknown`: the Thunderbird busy check (lsof) could not
 * answer, so the engine refused rather than write. "Close your mail app" would be the wrong fix, so it
 * gets its own sentence.
 */
function cannotRuleOutMailClient(err: Err): boolean {
  return err.error === 'mail_store_busy' && (err as { reason?: unknown }).reason === 'mail_client_unknown';
}

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();

export interface ThreadItem {
  id: string;
  accountId: string;
  subject: string | null;
  contactId: string | null;
  lastMessageAt: string | null;
  lastDirection: string | null;
  messageCount: number;
  draftReady: boolean;
  bucket: string;
}

interface AccountItem {
  id: string;
  adapter: string;
  address: string;
  /** False after a restore: the folder was on another computer until somebody connects it again. */
  hasFolder: boolean;
  lastIndexedAt: string | null;
}

interface ThreadMessage {
  id: string;
  subject: string | null;
  fromAddress: string | null;
  direction: string;
  sentAt: string | null;
  body: string | null;
  stale?: boolean;
  error?: string;
}

interface LabelField {
  fieldDefId: string;
  key: string;
  options: string[];
}

/** One E06 draft run, as `draft_list` answers it (body read on demand from the Drafts folder). */
interface DraftRun {
  id: string;
  grounded: boolean;
  status: string;
  modelRef: string | null;
  body: string | null;
  draftGone: boolean;
  modelChanged: boolean;
}

function parseDraftRuns(body: unknown): DraftRun[] {
  const runs = (body as { runs?: unknown })?.runs;
  if (!Array.isArray(runs)) return [];
  return runs
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .filter((r) => typeof r.id === 'string')
    .map((r) => ({
      id: r.id as string,
      grounded: r.grounded === true,
      status: typeof r.status === 'string' ? r.status : 'failed',
      modelRef: typeof r.modelRef === 'string' ? r.modelRef : null,
      body: typeof r.body === 'string' ? r.body : null,
      draftGone: r.draftGone === true,
      modelChanged: r.modelChanged === true,
    }));
}

/** One verified ledger line for the facts block: A16's own figures, formatted for the viewer. */
interface FactLine {
  key: string;
  text: string;
}

function parseThreads(body: unknown): ThreadItem[] | null {
  const items = (body as { items?: unknown })?.items;
  if (!Array.isArray(items)) return null;
  const out: ThreadItem[] = [];
  for (const raw of items) {
    if (raw === null || typeof raw !== 'object') return null;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== 'string' || typeof t.bucket !== 'string') return null;
    out.push({
      id: t.id,
      accountId: typeof t.accountId === 'string' ? t.accountId : '',
      subject: typeof t.subject === 'string' ? t.subject : null,
      contactId: typeof t.contactId === 'string' ? t.contactId : null,
      lastMessageAt: typeof t.lastMessageAt === 'string' ? t.lastMessageAt : null,
      lastDirection: typeof t.lastDirection === 'string' ? t.lastDirection : null,
      messageCount: typeof t.messageCount === 'number' ? t.messageCount : 0,
      draftReady: t.draftReady === true,
      bucket: t.bucket,
    });
  }
  return out;
}

function parseAccounts(body: unknown): AccountItem[] {
  const accounts = (body as { accounts?: unknown })?.accounts;
  if (!Array.isArray(accounts)) return [];
  return accounts
    .filter((a): a is Record<string, unknown> => a !== null && typeof a === 'object')
    .filter((a) => typeof a.id === 'string' && typeof a.address === 'string')
    .map((a) => ({
      id: a.id as string,
      adapter: typeof a.adapter === 'string' ? a.adapter : '',
      address: a.address as string,
      hasFolder: a.storePath !== '',
      lastIndexedAt: typeof a.lastIndexedAt === 'string' ? a.lastIndexedAt : null,
    }));
}

interface SavedView {
  id: string;
  name: string;
}

function parseViews(body: unknown): SavedView[] {
  const views = (body as { savedViews?: unknown })?.savedViews;
  if (!Array.isArray(views)) return [];
  return views
    .filter((v): v is { viewId?: string; id?: string; name: string } => v !== null && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string')
    .map((v) => ({ id: (v.viewId ?? v.id ?? '') as string, name: v.name }))
    .filter((v) => v.id !== '');
}

/** ← eingehend · → ausgehend · ✎ Entwurf: glyph AND label, never colour alone. */
/** The direction of a message as a drawn arrow (K-22: no text arrows); the word beside it carries it. */
function DirectionGlyph({ direction }: { direction: string | null | undefined }) {
  const inbound = direction !== 'outbound';
  return (
    <svg className="mail-direction-glyph" width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {inbound ? <path d="M19 12H5M11 6l-6 6 6 6" /> : <path d="M5 12h14M13 6l6 6-6 6" />}
    </svg>
  );
}

const BUCKETS = ['needs_reply', 'drafted', 'done'] as const;

interface ConnectDraft {
  adapter: string;
  storePath: string;
  address: string;
}

/** A restored account the folder may belong to: how many of the letters it knows lie in the folder. */
interface WaitingAccount {
  accountId: string;
  letters: number;
  found: number;
  /** The date of its newest letter: two accounts from one backup may count alike. */
  newest?: string | null;
  /** It has a folder and would leave it. */
  connected?: boolean;
}

const EMPTY_CONNECT: ConnectDraft = { adapter: 'apple_mail', storePath: '', address: '' };

export function Correspondence() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [threads, setThreads] = useState<ThreadItem[]>([]);
  const [accounts, setAccounts] = useState<AccountItem[]>([]);
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewId, setViewId] = useState('');
  const [labelField, setLabelField] = useState<LabelField | null>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [connecting, setConnecting] = useState(false);
  const storePathId = useId();
  const [connect, setConnect] = useState<ConnectDraft>(EMPTY_CONNECT);
  // The letters did not say whose folder it is: the accounts that wait, and the one the person picks (no guess is preset).
  const [waiting, setWaiting] = useState<WaitingAccount[] | null>(null);
  const [owner, setOwner] = useState('');
  const editConnect = (next: ConnectDraft): void => {
    setConnect(next);
    setWaiting(null);
    setOwner('');
  };
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [bucketFilter, setBucketFilter] = useState<string | null>(null);

  const canWrite = can(CAP.mailWrite);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [listed, accountList, savedViews, fields] = await Promise.all([
      client.call('mail_threads_list', { workspaceId, ...(viewId === '' ? {} : { savedViewId: viewId }) }),
      client.call('mail_accounts_list', { workspaceId }),
      client.call('list_saved_views', { workspaceId, entityKind: 'mail_thread' }),
      client.call('list_field_defs', { workspaceId, entityKind: 'mail_thread' }),
    ]);
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseThreads(listed.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setThreads(parsed);
    if (!isErr(accountList.body)) setAccounts(parseAccounts(accountList.body));
    // The picker and the label control both degrade honestly: a refused read leaves the queue intact.
    if (!isErr(savedViews.body)) setViews(parseViews(savedViews.body));
    if (!isErr(fields.body)) {
      const defs = (fields.body as unknown as { fieldDefs?: { fieldDefId: string; key: string; type: string; options: string[] | null }[] }).fieldDefs;
      const select = Array.isArray(defs) ? defs.find((d) => d.type === 'select' && Array.isArray(d.options)) : undefined;
      setLabelField(select === undefined ? null : { fieldDefId: select.fieldDefId, key: select.key, options: select.options ?? [] });
      if (select !== undefined && parsed.length > 0) {
        const values = await Promise.all(
          parsed.map((thread) => client.call('list_field_values', { workspaceId, entityKind: 'mail_thread', entityId: thread.id })),
        );
        const next: Record<string, string> = {};
        values.forEach((res, i) => {
          if (isErr(res.body)) return;
          const rows = (res.body as unknown as { values?: { key: string; value: unknown }[] }).values ?? [];
          const hit = rows.find((row) => row.key === select.key);
          const thread = parsed[i];
          if (hit !== undefined && typeof hit.value === 'string' && thread !== undefined) next[thread.id] = hit.value;
        });
        setLabels(next);
      }
    }
    setLoading(false);
  }, [client, workspaceId, viewId]);

  useEffect(() => {
    void load();
  }, [load]);

  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        if (response.body.reason === 'account_unclear') setWaiting((response.body as { waiting?: WaitingAccount[] }).waiting ?? []);
        return null;
      }
      await load();
      return response.body as unknown as Record<string, unknown>;
    },
    [client, workspaceId, load],
  );

  const submitConnect = useCallback(async () => {
    const body = await write('mail_connect', {
      ...(owner === '' ? {} : { accountId: owner }),
      adapter: connect.adapter,
      storePath: connect.storePath.trim(),
      address: connect.address.trim(),
      idempotencyKey: newKey(),
    });
    if (body !== null) {
      setConnecting(false);
      editConnect(EMPTY_CONNECT);
      // The first reindex rides the connect (spec US-E04.1: "the first reindex is queued").
      const accountId = body.accountId;
      if (typeof accountId === 'string') await write('mail_reindex', { accountId, idempotencyKey: newKey() });
    }
  }, [write, connect, owner]);

  const reindexAll = useCallback(async () => {
    // An account that waits for its folder has nothing to read; it is asked only when no other account answers.
    const readable = accounts.filter((a) => a.hasFolder);
    for (const account of readable.length > 0 ? readable : accounts) {
      await write('mail_reindex', { accountId: account.id, idempotencyKey: newKey() });
    }
  }, [write, accounts]);

  const openThread = useCallback(
    async (threadId: string) => {
      if (workspaceId === null) return;
      if (openThreadId === threadId) {
        setOpenThreadId(null);
        setMessages([]);
        return;
      }
      const response = await client.call('mail_thread_get', { workspaceId, threadId });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return;
      }
      const got = (response.body as unknown as { messages?: ThreadMessage[] }).messages ?? [];
      setOpenThreadId(threadId);
      setMessages(got);
    },
    [client, workspaceId, openThreadId],
  );

  const setLabel = useCallback(
    async (threadId: string, value: string) => {
      if (labelField === null) return;
      const body = await write('set_field_value', {
        entityKind: 'mail_thread',
        entityId: threadId,
        fieldKey: labelField.key,
        value: value === '' ? null : value,
        idempotencyKey: newKey(),
      });
      if (body !== null) setNotice(null);
    },
    [write, labelField],
  );

  const errorMessage = (error: Err): string => {
    if (error.reason === 'account_unclear') return t('mail.error.account_unclear');
    if (cannotRuleOutMailClient(error)) return t('mail.error.mail_client_unknown');
    const known = ['needs_mailstore', 'unknown_mail_adapter', 'drafts_not_writable', 'mail_store_busy', 'mail_store_changed', 'message_moved'];
    return refusalText(t, error, { own: 'mail.error', known, keys: { permission_denied: 'mail.error.permissionDenied.write' } });
  };

  // D311: one list, the three states as its groups. The subject names the row and the row opens the thread.
  // The label is a column only when a select field def exists.
  const columns = useMemo<TableColumn<ThreadItem>[]>(
    () => [
      {
        key: 'direction',
        header: t('mail.column.direction'),
        kind: 'category',
        value: (thread) => t(`mail.direction.${thread.lastDirection ?? 'inbound'}`),
        render: (thread) => (
          <span className="mail-direction">
            <DirectionGlyph direction={thread.lastDirection} />
            {t(`mail.direction.${thread.lastDirection ?? 'inbound'}`)}
          </span>
        ),
      },
      {
        key: 'subject',
        name: true,
        header: t('mail.column.subject'),
        value: (thread) => thread.subject ?? t('mail.thread.noSubject'),
        render: (thread) => (
          // K-21/K-12: the row itself opens the thread (onRowClick below); the subject reads in ink 500.
          <span className="mail-subject-cell">
            <span className="mail-row-subject">{thread.subject ?? t('mail.thread.noSubject')}</span>
            {thread.draftReady && <Status kind="pending" label={t('mail.draft.badge')} className="mail-draft-status" />}
          </span>
        ),
      },
      { key: 'messages', header: t('mail.column.messages'), kind: 'number', align: 'start', value: (thread) => thread.messageCount },
      {
        key: 'last',
        header: t('mail.column.last'),
        kind: 'date',
        value: (thread) => (thread.lastMessageAt === null ? null : bookDayOf(thread.lastMessageAt)),
        render: (thread) =>
          thread.lastMessageAt === null ? <span className="mail-muted">&ndash;</span> : formatDate(bookDayOf(thread.lastMessageAt)),
      },
      {
        key: 'state',
        header: t('mail.bucket.label'),
        kind: 'status',
        hidden: true,
        value: (thread) => t(`mail.bucket.${thread.bucket}`),
      },
      ...(labelField !== null
        ? [
            {
              key: 'label',
              header: t('mail.field.label'),
              kind: 'category',
              value: (thread: ThreadItem) => labels[thread.id] ?? null,
              render: (thread: ThreadItem) => labels[thread.id] ?? <span className="mail-muted">&ndash;</span>,
            } satisfies TableColumn<ThreadItem>,
          ]
        : []),
    ],
    [t, labelField, labels],
  );
  const needle = search.trim().toLowerCase();
  const keep = useCallback(
    (thread: ThreadItem) =>
      (BUCKETS as readonly string[]).includes(thread.bucket) &&
      (bucketFilter === null || thread.bucket === bucketFilter) &&
      (needle === '' || (thread.subject ?? '').toLowerCase().includes(needle)),
    [bucketFilter, needle],
  );
  const group = useCallback(
    (rows: readonly ThreadItem[]): DataTableGroup<ThreadItem>[] =>
      // Nothing left by a filter: the table says so and offers to clear it.
      rows.length === 0 ? [] : BUCKETS.filter((bucket) => bucketFilter === null || bucket === bucketFilter).map((bucket) => {
        const own = rows.filter((thread) => thread.bucket === bucket);
        return {
          key: bucket,
          header: (
            <>
              <h2 className="mail-section-title">
                {t(`mail.bucket.${bucket}`)}
                <span className="mail-count">{own.length}</span>
              </h2>
              {own.length === 0 && <p className="mail-section-empty">{t('mail.section.empty')}</p>}
            </>
          ),
          rows: own,
        };
      }),
    [t, bucketFilter],
  );
  const list = useTableList<ThreadItem>({ id: 'correspondence', columns, rows: threads, rowKey: (thread) => thread.id, loads: 'all', keep, group });

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('mail.error.permissionDenied.read')} />;

  const connectPanel = (
    <form
      id="mail-connect-form"
      className="mail-connect"
      aria-label={t('mail.action.connect')}
      onSubmit={(e) => {
        e.preventDefault();
        void submitConnect();
      }}
    >
      <div className="mail-connect-fields form-stack">
        <Field label={t('mail.connect.adapter')} explain="mailApps" size="short">
          <Select
            value={connect.adapter}
            onChange={(val) => editConnect({ ...connect, adapter: val })}
            options={[
              { value: 'apple_mail', label: t('mail.connect.adapter_apple_mail') },
              { value: 'thunderbird', label: t('mail.connect.adapter_thunderbird') },
            ]}
            ariaLabel={t('mail.connect.adapter')}
          />
        </Field>
        <Field label={t('mail.connect.storePath')} size="full">
          <input className="field" id={storePathId} type="text" value={connect.storePath} onChange={(e) => editConnect({ ...connect, storePath: e.target.value })} required />
        </Field>
        <Field label={t('mail.connect.address')} explain="mailPassword">
          <input className="field" type="email" value={connect.address} onChange={(e) => editConnect({ ...connect, address: e.target.value })} required />
        </Field>
        {waiting !== null && (
          <Field label={t('mail.connect.owner')} {...(waiting.length > 0 ? { info: t(waiting.some((a) => a.connected === true) ? 'mail.connect.owner_info_connected' : 'mail.connect.owner_info') } : {})}>
            <Select
              value={owner}
              onChange={setOwner}
              options={[
                { value: '', label: t('mail.connect.owner_pick') },
                ...waiting.map((a) => ({ value: a.accountId, label: a.newest
                    ? t(a.connected === true ? 'mail.connect.owner_connected' : 'mail.connect.owner_waiting_newest', { found: a.found, letters: a.letters, date: formatDate(bookDayOf(a.newest)) })
                    : t('mail.connect.owner_waiting', { found: a.found, letters: a.letters }) })),
                { value: 'new', label: t('mail.connect.owner_new') },
              ]}
              ariaLabel={t('mail.connect.owner')}
            />
          </Field>
        )}
      </div>
    </form>
  );

  // The label changes under the row's Mehr, one item per option (the current one checked), never a select in a cell.
  const rowActions =
    labelField !== null && canWrite
      ? (thread: ThreadItem) => [
          {
            key: 'label-none',
            group: t('mail.field.label'),
            label: t('mail.field.none'),
            checked: (labels[thread.id] ?? '') === '',
            onSelect: () => void setLabel(thread.id, ''),
          },
          ...labelField.options.map((option) => ({
            key: `label-${option}`,
            group: t('mail.field.label'),
            label: option,
            checked: labels[thread.id] === option,
            onSelect: () => void setLabel(thread.id, option),
          })),
        ]
      : undefined;

  const facets: FilterFacet[] = [
    ...(views.length > 0
      ? [
          {
            key: 'view',
            label: t('mail.view.label'),
            options: views.map((view) => ({ value: view.id, label: view.name })),
            value: viewId === '' ? null : viewId,
            onChange: (value: string | null) => setViewId(value ?? ''),
          } satisfies FilterFacet,
        ]
      : []),
    {
      key: 'bucket',
      label: t('mail.bucket.label'),
      options: BUCKETS.map((bucket) => ({ value: bucket, label: t(`mail.bucket.${bucket}`) })),
      value: bucketFilter,
      onChange: setBucketFilter,
    },
  ];
  const clearFilters = () => {
    setSearch('');
    setBucketFilter(null);
    setViewId('');
  };

  // The thread whose reading drawer is open, resolved from the current queue so a drawer whose thread
  // left the list (a new saved view, a reindex) has nothing to render.
  const openRow = openThreadId === null ? null : (threads.find((thread) => thread.id === openThreadId) ?? null);

  return (
    <section className="mail" aria-labelledby="mail-title">
      <SurfaceHeader
        title={t('mail.route.title')}
        titleId="mail-title"
        help={<SurfaceHelp surface="Correspondence" />}
        {...(loading || failed ? {} : list.count)}
        actions={
          <>
            {!loading && !failed && threads.length > 0 && <TableGear />}
            {accounts.length > 0 && (
              <IconButton icon="refresh" name={t('mail.action.reindex')} context={t('mail.action.reindexContext')} onClick={() => void reindexAll()} />
            )}
            {accounts.length > 0 && canWrite && (
              <button type="button" className="btn btn--primary" onClick={() => setConnecting(true)}>
                {t('mail.action.connect')}
              </button>
            )}
          </>
        }
      />

      {accounts.length > 0 && (
        <p className="mail-account-line">
          <span className="mail-account-title">{t('mail.account.title')}:</span>{' '}
          {accounts.map((account) => (
            <span key={account.id} className="mail-account">
              {account.hasFolder ? (
                <>
                  {t('mail.account.connected', { address: account.address })}{' '}
                  {account.lastIndexedAt === null
                    ? t('mail.account.never')
                    : t('mail.account.lastIndexed', { at: formatDate(bookDayOf(account.lastIndexedAt)) })}
                </>
              ) : (
                t('mail.account.noFolder', { address: account.address })
              )}
            </span>
          ))}
        </p>
      )}

      {notice !== null && <ActionFeedback tone="info" message={notice} />}
      {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
      {failed && <ErrorBanner message={t('mail.error.transport')} context="read" onRetry={() => void load()} />}

      {connecting && canWrite && (
        <DetailDrawer
          open
          onClose={() => setConnecting(false)}
          title={t('mail.action.connect')}
          closeLabel={t('mail.action.close')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setConnecting(false)}>
                {t('mail.action.discard')}
              </button>
              <button type="submit" form="mail-connect-form" className="btn btn--primary">
                {t('mail.action.connect')}
              </button>
            </>
          }
        >
          {connectPanel}
        </DetailDrawer>
      )}

      {loading ? (
        <Skeleton rows={4} height={36} labelKey="mail.loading" />
      ) : failed ? null : threads.length === 0 && accounts.length === 0 ? (
        // The honest empty state IS the connect affordance (US-E04.1): named clients, no password,
        // and nothing resembling a provider sign-in. Hidden without mail.write.
        <EmptyState
          title={t('mail.empty')}
          hint={t('mail.emptyConnectHint')}
          {...(canWrite ? { action: { label: t('mail.action.connect'), onClick: () => setConnecting(true) } } : {})}
        />
      ) : threads.length === 0 ? (
        <EmptyState
          title={t('mail.empty')}
          hint={t('mail.emptyIndexHint')}
          action={{ label: t('mail.action.reindex'), onClick: () => void reindexAll() }}
        />
      ) : (
        <>
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('mail.search')}
            searchPlaceholder={t('mail.search')}
            onClear={clearFilters}
            clearLabel={t('mail.filter.clear')}
            facets={facets}
          />
          <DataTable
            list={list}
            onRowClick={(thread) => void openThread(thread.id)}
            rowLabel={(thread) => `${t('mail.action.open')}: ${thread.subject ?? t('mail.thread.noSubject')}`}
            {...(rowActions === undefined
              ? {}
              : {
                  rowActions,
                  rowActionsLabel: (thread: ThreadItem) => t('mail.rowActions', { title: thread.subject ?? t('mail.thread.noSubject') }),
                })}
            caption={t('mail.route.title')}
          />
        </>
      )}

      {/* The thread reading view in the shared DetailDrawer (D118 B2): the primitive owns the focus
          trap, the scrim and Escape, and returns focus to the subject that opened it. Keyed on the
          thread so the draft pane cannot outlive the thread it was opened for. */}
      {openRow !== null && (
        <DetailDrawer
          key={openRow.id}
          open
          onClose={() => {
            setOpenThreadId(null);
            setMessages([]);
          }}
          title={openRow.subject ?? t('mail.thread.noSubject')}
          closeLabel={t('mail.action.close')}
        >
          <div className="mail-reading">
            {openRow.bucket === 'drafted' && <p className="mail-drafted-note">{t('mail.draft.in_drafts')}</p>}
            {messages.map((message) => (
              <article key={message.id} className="mail-message">
                <header className="mail-message-head">
                  <span className="mail-direction">
                    <DirectionGlyph direction={message.direction} />
                    {t(`mail.direction.${message.direction}`)}
                  </span>
                  <span>{message.fromAddress ?? ''}</span>
                  {message.sentAt !== null && <span>{formatDate(bookDayOf(message.sentAt))}</span>}
                </header>
                {message.error === 'message_moved' || message.error === 'message_awaited' ? (
                  <p className="mail-message-issue">{refusalText(t, message.error, { own: 'mail.error' })}</p>
                ) : (
                  <>
                    {message.stale === true && (
                      <p className="mail-message-issue">
                        <Status kind="warn" label={t('mail.msg.stale')} />
                      </p>
                    )}
                    <pre className="mail-message-body">{message.body ?? ''}</pre>
                  </>
                )}
              </article>
            ))}
            {/* E06: the draft pane, beside the thread it answers (no new route). */}
            <DraftPane workspaceId={workspaceId} thread={openRow} />
          </div>
        </DetailDrawer>
      )}
    </section>
  );
}
/**
 * E06's draft pane, on the existing Korrespondenz route beside the thread it answers (spec §6: no
 * new route, no new screen). Five states: skeleton while loading, "Noch kein Entwurf." with the
 * generate CTA, specific inline errors (never a stack trace), the draft with its grounding
 * statement (glyph + label, never colour alone) and its live facts block, and the padlock posture
 * (generate/regenerate hidden without `draft.write`, the facts block hidden without `read_sales`,
 * never shown-then-rejected). The review note states the P8-by-construction fact: the human reads
 * and sends in their own mail app, and TILL never sends.
 */
function DraftPane({ workspaceId, thread }: { workspaceId: string; thread: ThreadItem }) {
  const t = useT();
  const client = useClient();
  const { can } = useCapabilities();
  const canDraft = can(CAP.draftWrite);
  const canSeeBooks = can(CAP.readSales);

  const [loading, setLoading] = useState(true);
  const [runs, setRuns] = useState<DraftRun[]>([]);
  const [facts, setFacts] = useState<FactLine[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // D161.2: the regenerate the engine held back because the person edited the draft in their mail
  // app (`draft_edited`). Kept so the explicit overwrite resends the SAME request, hint included.
  const [edited, setEdited] = useState<{ draftRunId: string; hint?: string } | null>(null);

  const loadFacts = useCallback(async () => {
    if (thread.contactId === null || !canSeeBooks) {
      setFacts([]);
      return;
    }
    const resp = await client.call('customer_balance', { workspaceId, customerId: thread.contactId });
    if (isErr(resp.body)) {
      setFacts([]);
      return;
    }
    const body = resp.body as unknown as {
      items?: { kind: string; number: string | null; openMinor: number; currency: string; dueDate: string | null }[];
      baseTotalOpenMinor?: number;
      baseCurrency?: string;
    };
    const lines: FactLine[] = [];
    for (const item of (body.items ?? []).filter((i) => i.kind === 'document').slice(0, 6)) {
      lines.push({
        key: `oi-${item.number ?? item.dueDate ?? lines.length}`,
        text: `${t('draft.fact.invoice', { number: item.number ?? '' })}: ${formatMoney(item.openMinor, item.currency)}${
          item.dueDate === null ? '' : ` · ${t('draft.fact.due', { date: formatDate(item.dueDate) })}`
        }`,
      });
    }
    if ((body.items ?? []).length > 0) {
      lines.push({
        key: 'total',
        text: `${t('draft.fact.total')}: ${formatMoney(body.baseTotalOpenMinor ?? 0, body.baseCurrency ?? 'CHF')}`,
      });
    }
    setFacts(lines);
  }, [client, workspaceId, thread.contactId, canSeeBooks, t]);

  const load = useCallback(async () => {
    setLoading(true);
    const listed = await client.call('draft_list', { workspaceId, threadId: thread.id });
    if (!isErr(listed.body)) setRuns(parseDraftRuns(listed.body));
    await loadFacts();
    setLoading(false);
  }, [client, workspaceId, thread.id, loadFacts]);

  useEffect(() => {
    void load();
  }, [load]);

  const draftErrorMessage = (err: Err): string => {
    if (cannotRuleOutMailClient(err)) return t('draft.error.mail_client_unknown');
    const known = [
      'nothing_to_reply_to',
      'needs_voice_profile',
      'needs_local_runtime',
      'needs_mailstore',
      'source_changed',
      'draft_gone',
      'generation_failed',
      'drafts_not_writable',
      'mail_store_busy',
      'mail_store_changed',
    ];
    return refusalText(t, err, { own: 'draft.error', known, keys: { permission_denied: 'draft.error.forbidden' } });
  };

  const generate = useCallback(async () => {
    setBusy(true);
    setError(null);
    const resp = await client.call('draft_generate', { workspaceId, threadId: thread.id, idempotencyKey: newKey() });
    setBusy(false);
    if (isErr(resp.body)) {
      setError(draftErrorMessage(resp.body));
      return;
    }
    await load();
  }, [client, workspaceId, thread.id, load]);

  const regenerate = useCallback(
    async (draftRunId: string, hint?: string, overwriteEdits = false) => {
      setBusy(true);
      setError(null);
      setEdited(null);
      const resp = await client.call('draft_regenerate', {
        workspaceId,
        draftRunId,
        ...(hint === undefined ? {} : { hint }),
        ...(overwriteEdits ? { overwriteEdits: true } : {}),
        idempotencyKey: newKey(),
      });
      setBusy(false);
      if (isErr(resp.body)) {
        // Not an error but a question: the person's unsent edits are theirs, so the pane asks before
        // anything is overwritten, and only the explicit choice resends with `overwriteEdits`.
        if (resp.body.error === 'draft_edited' && !overwriteEdits) {
          setEdited(hint === undefined ? { draftRunId } : { draftRunId, hint });
          return;
        }
        setError(draftErrorMessage(resp.body));
        return;
      }
      await load();
    },
    [client, workspaceId, load],
  );

  const latest = runs[0];

  if (loading) {
    return (
      <section className="mail-draft-pane" aria-label={t('draft.pane.title')} role="status" aria-busy="true">
        <h3 className="mail-draft-title">{t('draft.pane.title')}</h3>
        <Skeleton rows={3} />
      </section>
    );
  }

  return (
    <section className="mail-draft-pane" aria-label={t('draft.pane.title')}>
      <div className="mail-draft-head">
        <h3 className="mail-draft-title">{t('draft.pane.title')}</h3>
        <PageExplain of="draftSend" />
      </div>
      {error !== null && <p className="mail-draft-error" role="alert">{error}</p>}
      {edited !== null && (
        <div className="mail-draft-edited" role="status">
          <p className="mail-draft-error">{t('draft.edited.question')}</p>
          <div className="mail-draft-actions">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy}
              onClick={() => void regenerate(edited.draftRunId, edited.hint, true)}
            >
              {t('draft.edited.overwrite')}
            </button>
            <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => setEdited(null)}>
              {t('draft.edited.keep')}
            </button>
          </div>
        </div>
      )}

      {latest === undefined || latest.body === null ? (
        <>
          <p className="mail-draft-empty">
            {latest !== undefined && latest.draftGone ? t('draft.error.draft_gone') : t('draft.empty')}
          </p>
          {canDraft && (
            <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => void generate()}>
              {busy ? t('draft.generating') : t('draft.action.generate')}
            </button>
          )}
        </>
      ) : (
        <>
          <pre className="mail-draft-body">{latest.body}</pre>
          {/* US-E06.3 permission posture: without `read_sales` the grounding statement AND the
              facts block never render, whatever the flag says: a viewer who may not see the books
              may not read a money statement off a draft pane either. */}
          {canSeeBooks && (
            <p className="mail-draft-grounding">
              <Status kind={latest.grounded ? 'success' : 'neutral'} label={latest.grounded ? t('draft.grounded.on') : t('draft.grounded.off')} />
              {latest.modelChanged && <span className="mail-draft-model-note"> · {t('draft.model.changed')}</span>}
            </p>
          )}
          {latest.grounded && canSeeBooks && (
            <div className="mail-draft-facts">
              <h4 className="mail-draft-facts-title">{t('draft.grounded.facts')}</h4>
              {facts.length === 0 ? (
                <p className="mail-draft-facts-empty">{t('draft.grounded.no_history')}</p>
              ) : (
                <ul>
                  {facts.map((fact) => (
                    <li key={fact.key} className="t-num">
                      {fact.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {canDraft && (
            <div className="mail-draft-actions">
              <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => void regenerate(latest.id)}>
                {busy ? t('draft.generating') : t('draft.action.regenerate')}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => void regenerate(latest.id, t('draft.hint.shorter'))}>
                {t('draft.hint.shorter')}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => void regenerate(latest.id, t('draft.hint.formal'))}>
                {t('draft.hint.formal')}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export default Correspondence;
