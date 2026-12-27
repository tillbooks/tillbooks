/**
 * A04, the opening-balance step (`/opening-balance`, owner 02.12.2026): the Eröffnungsbilanz as its own
 * page, with or without a migration. Linked from Einrichten, off the rail.
 *
 * THREE STATES, READ FROM THE ENGINE (`get_opening_balances`), never decided here:
 *  - `entry`: a standing opening entry. Shown read-only with its lines and totals. A DIRECT entry offers a
 *    correction, which is a storno (`reverse_entry`, dated on the opening date so a fresh set can follow on
 *    that date); an entry the MIGRATION wrote links to `/migration`, whose own rollback moves the plan with
 *    it. No second opening entry is offered while one stands: the engine refuses one too.
 *  - `carried_forward`: the prior year is closed and this year opens on its carried balance sheet. Read-only.
 *  - `none`: the form. Enter the balance per account, or import a balance list (CSV/XLSX). Either way the
 *    engine previews first (`preview_opening_balances` / `preview_opening_import`), and Buchen sends that
 *    preview's digest (`expectPreviewSha256`, D213), so what is booked is exactly what was shown.
 *
 * THE DIFFERENCE IS NEVER PLUGGED. The engine refuses an unbalanced set unless a difference account is named
 * explicitly, so the difference account starts empty here. The workspace setting
 * `ledger.opening_difference_account` (D172, 9100 by default) only puts a one-click suggestion beside a
 * difference; picking it is the person's act.
 *
 * THE PADLOCK (A24): every write needs `post`. Without it the page reads, and Buchen and Stornieren stay
 * disabled with the reason on hover. The engine gate is the real one.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useIdempotencyKey } from '../../lib/idempotency';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate, formatMoney } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { Field } from '../../components/Field';
import { Select, type SelectOption } from '../../components/Select';
import { Segmented } from '../../components/Segmented';
import { DateField } from '../../components/DateField';
import { FileDrop } from '../../components/FileDrop';
import { DataTable, type DataTableColumn, type DataTableGroup } from '../../components/DataTable';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { useCan, CAP } from '../../lib/capabilities';
import { entryHref } from '../../lib/addresses';
import {
  BALANCE_TYPES,
  MAPPING_ROLES,
  balanceAccountsOf,
  base64Of,
  chartOf,
  cleanMapping,
  draftTotals,
  parseImportFile,
  parseImportPreview,
  parseOpeningPreview,
  parseOpeningState,
  refusalViewOf,
  settingValueOf,
  type ChartAccount,
  type DraftRow,
  type ImportFile,
  type ImportMapping,
  type ImportPreview,
  type ImportPreviewLine,
  type MappingRole,
  type OpeningLineView,
  type OpeningPreview,
  type OpeningState,
} from './model';
import './OpeningBalance.css';

type Translate = ReturnType<typeof useT>;

/** The setting the difference suggestion reads (src/core/ledger/openingSettings.ts). */
const DIFFERENCE_SETTING = 'ledger.opening_difference_account';
const SETTINGS_HREF = `/settings/buchhaltung?focus=${DIFFERENCE_SETTING}`;

/** A refusal in the page's own words, with the figures it names. */
function refusalLine(t: Translate, error: Err, currency: string): string {
  const view = refusalViewOf(error);
  return refusalText(t, error, {
    own: 'openingBalance.refusal',
    params: {
      difference: formatMoney(Math.abs(view?.differenceMinor ?? 0), currency),
      account: view?.account ?? '',
      hint: view?.differenceAccountHint ?? '',
      date: (view?.openedOn ?? []).map((d) => formatDate(d)).join(', '),
      lastDay: view?.lastDayBefore ? formatDate(view.lastDayBefore) : '',
    },
  });
}

export function OpeningBalance() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [state, setState] = useState<OpeningState | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<Err | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setReadError(null);
    const { body } = await client.call('get_opening_balances', { workspaceId });
    if (isErr(body)) {
      setReadError(body);
      setLoading(false);
      return;
    }
    let parsed = parseOpeningState(body);
    // An opening entry standing in another fiscal year (the adoption year next year) is the one this page is
    // about, but ONLY when this year has nothing at all. A carried year is the answer for this year: after a
    // close the earlier opening is history in a sealed year, not a position to show or correct (critic, 02.12.2026).
    const standing = parsed?.openingYears[0];
    if (parsed !== null && parsed.source === 'none' && standing !== undefined) {
      const again = await client.call('get_opening_balances', { workspaceId, year: standing });
      if (!isErr(again.body)) parsed = parseOpeningState(again.body) ?? parsed;
    }
    setState(parsed);
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (workspaceId === null) return <NoWorkspaceState />;
  const denied = readError?.error === 'permission_denied';

  return (
    <section className="opening">
      <SurfaceHeader
        title={t('openingBalance.title')}
        help={<SurfaceHelp surface="OpeningBalance" />}
        settingsHref={SETTINGS_HREF}
        settingsContext={t('openingBalance.settingsContext')}
      />
      {loading && <Skeleton rows={6} height={32} />}
      {!loading && denied && <PermissionDenied body={t('openingBalance.needsRead', { right: t('capability.read_books') })} />}
      {!loading && readError !== null && !denied && (
        <ErrorBanner error={readError} context="read" message={refusalLine(t, readError, 'CHF')} onRetry={() => void load()} />
      )}
      {!loading && readError === null && state !== null && state.source === 'entry' && (
        <StandingOpening state={state} onReversed={() => void load()} />
      )}
      {!loading && readError === null && state !== null && state.source === 'carried_forward' && <CarriedOpening state={state} />}
      {!loading && readError === null && state !== null && state.source === 'none' && (
        <OpeningForm state={state} onPosted={() => void load()} />
      )}
    </section>
  );
}

/** The read-only table of a position: Konto, Bezeichnung, Soll, Haben, with the totals in the foot. */
function PositionTable({ lines, currency, caption, t }: { lines: OpeningLineView[]; currency: string; caption: string; t: Translate }) {
  const columns: DataTableColumn<OpeningLineView>[] = [
    { key: 'number', header: t('openingBalance.account'), render: (l) => l.number },
    {
      key: 'name',
      name: true,
      header: t('openingBalance.name'),
      render: (l) =>
        l.role === 'difference' ? (
          <span className="opening-difference-name">
            {l.name} <span className="opening-tag">{t('openingBalance.differenceLine')}</span>
          </span>
        ) : (
          l.name
        ),
    },
    { key: 'debit', header: t('openingBalance.debit'), numeric: true, render: (l) => (l.debitMinor > 0 ? formatMoney(l.debitMinor, currency) : '') },
    { key: 'credit', header: t('openingBalance.credit'), numeric: true, render: (l) => (l.creditMinor > 0 ? formatMoney(l.creditMinor, currency) : '') },
  ];
  const debit = lines.reduce((s, l) => s + l.debitMinor, 0);
  const credit = lines.reduce((s, l) => s + l.creditMinor, 0);
  return (
    <DataTable
      columns={columns}
      rows={lines}
      rowKey={(l) => `${l.accountId}-${l.role ?? 'position'}`}
      caption={caption}
      footer={[
        { key: 'number', content: t('openingBalance.total') },
        { key: 'debit', content: formatMoney(debit, currency) },
        { key: 'credit', content: formatMoney(credit, currency) },
      ]}
    />
  );
}

/** A standing opening entry: shown, never offered twice. A direct one may be corrected by a storno. */
function StandingOpening({ state, onReversed }: { state: OpeningState; onReversed: () => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const holdsPost = useCan(CAP.post);
  const holdsCancel = useCan(CAP.cancelBookings);
  const canCancel = holdsPost && holdsCancel;
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  // One storno per entry: a second click of the same correction is the same write (§H-IDEMPOTENT).
  const reverseKey = useIdempotencyKey({ workspaceId, entryId: state.entryId, date: state.asOf, op: 'reverse_opening' });

  const reverse = async () => {
    if (workspaceId === null || state.entryId === null) return;
    setPending(true);
    setError(null);
    const { body } = await client.call('reverse_entry', {
      workspaceId,
      entryId: state.entryId,
      // Dated on the opening date, so the position nets to zero there and a fresh set can follow.
      date: state.asOf,
      idempotencyKey: reverseKey,
    });
    setPending(false);
    if (isErr(body)) {
      setError(body);
      return;
    }
    setConfirming(false);
    onReversed();
  };

  return (
    <div className="opening-block">
      <dl className="opening-facts">
        <div>
          <dt>{t('openingBalance.asOf')}</dt>
          <dd>{formatDate(state.asOf)}</dd>
        </div>
        {state.reference !== null && state.reference !== '' && (
          <div>
            <dt>{t('openingBalance.reference')}</dt>
            <dd>{state.reference}</dd>
          </div>
        )}
        <div>
          <dt>{t('openingBalance.origin')}</dt>
          <dd>{state.origin === 'migration' ? t('openingBalance.originMigration') : t('openingBalance.originDirect')}</dd>
        </div>
      </dl>
      <PositionTable lines={state.lines} currency={state.baseCurrency} caption={t('openingBalance.posted')} t={t} />
      <div className="opening-actions">
        {state.entryId !== null && (
          <Link className="btn btn--secondary btn--sm" to={entryHref(state.entryId)}>
            {t('openingBalance.openJournal')}
          </Link>
        )}
        {state.origin === 'migration' && (
          <Link className="btn btn--secondary btn--sm" to="/migration">
            {t('openingBalance.openMigration')}
          </Link>
        )}
        {/* The storno only where the engine says it can post (`reversible`: a direct entry whose date no
            lock covers), never one that is refused every time. */}
        {state.origin !== 'migration' &&
          state.reversible &&
          !confirming && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={!canCancel}
              title={canCancel ? undefined : t('openingBalance.needBookkeeper')}
              aria-label={canCancel ? t('openingBalance.reverse') : `${t('openingBalance.reverse')}: ${t('openingBalance.needBookkeeper')}`}
              onClick={() => setConfirming(true)}
            >
              {!canCancel && <LockGlyph size={14} />}
              {t('openingBalance.reverse')}
            </button>
          )}
      </div>
      {confirming && (
        <div className="opening-confirm panel" role="group" aria-label={t('openingBalance.reverseConfirmTitle')}>
          <p className="opening-confirm-title">{t('openingBalance.reverseConfirmTitle')}</p>
          <div className="opening-actions">
            <button type="button" className="btn btn--danger btn--sm" disabled={pending} onClick={() => void reverse()}>
              {pending ? t('openingBalance.reversing') : t('openingBalance.reverseConfirm')}
            </button>
            <button type="button" className="btn btn--ghost btn--sm" disabled={pending} onClick={() => setConfirming(false)}>
              {t('openingBalance.cancel')}
            </button>
          </div>
        </div>
      )}
      {error !== null && <ErrorBanner error={error} message={refusalLine(t, error, state.baseCurrency)} />}
    </div>
  );
}

/** The prior year's closing balance sheet, carried: the year opens on it, nothing to book. */
function CarriedOpening({ state }: { state: OpeningState }) {
  const t = useT();
  return (
    <div className="opening-block">
      <dl className="opening-facts">
        <div>
          <dt>{t('openingBalance.asOf')}</dt>
          <dd>{formatDate(state.asOf)}</dd>
        </div>
        <div>
          <dt>{t('openingBalance.origin')}</dt>
          <dd>{t('openingBalance.originCarried', { year: state.carriedFromYear ?? '' })}</dd>
        </div>
      </dl>
      <PositionTable lines={state.lines} currency={state.baseCurrency} caption={t('openingBalance.carried')} t={t} />
    </div>
  );
}

type Mode = 'enter' | 'import';

/** The form: the shared fields (Stichtag, Beleg, Differenzkonto) and the two ways to fill the position. */
function OpeningForm({ state, onPosted }: { state: OpeningState; onPosted: () => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [mode, setMode] = useState<Mode>('enter');
  const [asOf, setAsOf] = useState<string>(state.asOf);
  const [reference, setReference] = useState('');
  const [differenceAccount, setDifferenceAccount] = useState('');
  const [chart, setChart] = useState<ChartAccount[] | null>(null);
  const [chartError, setChartError] = useState<Err | null>(null);
  const [hintNumber, setHintNumber] = useState<string | null>(null);

  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('list_accounts', { workspaceId }).then(({ body }) => {
      if (!live) return;
      if (isErr(body)) setChartError(body);
      else setChart(chartOf(body));
    });
    void client.call('settings_get', { workspaceId, key: DIFFERENCE_SETTING }).then(({ body }) => {
      if (live && !isErr(body)) setHintNumber(settingValueOf(body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  const hint = useMemo(() => (chart === null || hintNumber === null ? null : chart.find((a) => a.number === hintNumber) ?? null), [chart, hintNumber]);
  const differenceOptions: SelectOption[] = useMemo(
    () => [{ value: '', label: t('openingBalance.noDifferenceAccount') }, ...(chart ?? []).map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))],
    [chart, t],
  );

  if (chartError !== null) return <ErrorBanner error={chartError} context="read" />;
  if (chart === null) return <Skeleton rows={6} height={32} />;

  const shared = { asOf, reference: reference.trim(), differenceAccount, currency: state.baseCurrency, hint, onUseHint: (id: string) => setDifferenceAccount(id), onPosted };

  return (
    <div className="opening-block">
      <div className="opening-head">
        <Field label={t('openingBalance.asOf')} size="date">
          <DateField value={asOf} onChange={(v) => setAsOf(v ?? state.asOf)} ariaLabel={t('openingBalance.asOf')} />
        </Field>
        <Field label={t('openingBalance.reference')} size="short">
          <input className="field" value={reference} onChange={(e) => setReference(e.target.value)} />
        </Field>
        <Field label={t('openingBalance.differenceAccount')} size="name">
          <Select value={differenceAccount} onChange={setDifferenceAccount} options={differenceOptions} ariaLabel={t('openingBalance.differenceAccount')} />
        </Field>
      </div>
      <Segmented<Mode>
        label={t('openingBalance.mode')}
        value={mode}
        onChange={setMode}
        options={[
          { value: 'enter', label: t('openingBalance.modeEnter') },
          { value: 'import', label: t('openingBalance.modeImport') },
        ]}
      />
      {mode === 'enter' ? <EnterPosition accounts={balanceAccountsOf({ accounts: chart })} {...shared} /> : <ImportPosition {...shared} />}
    </div>
  );
}

interface SharedProps {
  asOf: string;
  reference: string;
  differenceAccount: string;
  currency: string;
  hint: ChartAccount | null;
  onUseHint: (accountId: string) => void;
  onPosted: () => void;
}

/** The running totals and, while they differ, the one-click suggestion of the difference account. */
function RunningTotals({ debitMinor, creditMinor, currency, hint, differenceAccount, onUseHint }: {
  debitMinor: number;
  creditMinor: number;
  currency: string;
  hint: ChartAccount | null;
  differenceAccount: string;
  onUseHint: (accountId: string) => void;
}) {
  const t = useT();
  const difference = debitMinor - creditMinor;
  return (
    <div className="opening-totals" aria-live="polite">
      <span>
        {t('openingBalance.debit')} <span className="t-money">{formatMoney(debitMinor, currency)}</span>
      </span>
      <span>
        {t('openingBalance.credit')} <span className="t-money">{formatMoney(creditMinor, currency)}</span>
      </span>
      <span className={difference === 0 ? 'opening-diff opening-diff--zero' : 'opening-diff'} data-testid="opening-difference">
        {t('openingBalance.difference')} <span className="t-money">{formatMoney(Math.abs(difference), currency)}</span>
      </span>
      {difference !== 0 && hint !== null && differenceAccount !== hint.id && (
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => onUseHint(hint.id)}>
          {t('openingBalance.useHint', { account: `${hint.number} ${hint.name}` })}
        </button>
      )}
    </div>
  );
}

/** Buchen: the brass action. Enabled only on a clean preview of exactly this question. */
function PostButton({ verb, disabled, pending, onPost }: { verb: 'set_opening_balances' | 'import_opening_balances'; disabled: boolean; pending: boolean; onPost: () => void }) {
  const t = useT();
  const canPost = useCan(CAP.post);
  return verb === 'set_opening_balances' ? (
    <button
      type="button"
      className="btn btn--accent"
      data-money-commit="set_opening_balances"
      disabled={disabled || !canPost || pending}
      title={canPost ? undefined : t('openingBalance.needBookkeeper')}
      aria-label={canPost ? t('openingBalance.post') : `${t('openingBalance.post')}: ${t('openingBalance.needBookkeeper')}`}
      onClick={onPost}
    >
      {!canPost && <LockGlyph size={14} />}
      {pending ? t('openingBalance.posting') : t('openingBalance.post')}
    </button>
  ) : (
    <button
      type="button"
      className="btn btn--accent"
      data-money-commit="import_opening_balances"
      disabled={disabled || !canPost || pending}
      title={canPost ? undefined : t('openingBalance.needBookkeeper')}
      aria-label={canPost ? t('openingBalance.post') : `${t('openingBalance.post')}: ${t('openingBalance.needBookkeeper')}`}
      onClick={onPost}
    >
      {!canPost && <LockGlyph size={14} />}
      {pending ? t('openingBalance.posting') : t('openingBalance.post')}
    </button>
  );
}

const TYPE_LABEL: Record<(typeof BALANCE_TYPES)[number], string> = {
  asset: 'openingBalance.assets',
  liability: 'openingBalance.liabilities',
  equity: 'openingBalance.equity',
};

/** Enter the balance per account: Aktiven, Passiven, Eigenkapital, one Soll and one Haben field each. */
function EnterPosition({ accounts, asOf, reference, differenceAccount, currency, hint, onUseHint, onPosted }: SharedProps & { accounts: ChartAccount[] }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [draft, setDraft] = useState<Record<string, DraftRow>>({});
  const [preview, setPreview] = useState<{ asked: string; view: OpeningPreview } | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [pending, setPending] = useState(false);

  const totals = useMemo(() => draftTotals(accounts, draft), [accounts, draft]);
  const question = useMemo(
    () => ({
      workspaceId,
      asOf,
      lines: totals.lines,
      ...(differenceAccount !== '' ? { differenceAccount } : {}),
      ...(reference !== '' ? { reference } : {}),
    }),
    [workspaceId, asOf, totals.lines, differenceAccount, reference],
  );
  const asked = JSON.stringify(question);
  const key = useIdempotencyKey(question);
  const current = preview !== null && preview.asked === asked ? preview.view : null;

  const edit = (accountId: string, side: keyof DraftRow, value: string) =>
    setDraft((d) => ({ ...d, [accountId]: { debit: d[accountId]?.debit ?? '', credit: d[accountId]?.credit ?? '', [side]: value } }));

  const runPreview = async () => {
    setPending(true);
    setError(null);
    const { body } = await client.call('preview_opening_balances', question);
    setPending(false);
    if (isErr(body)) {
      setError(body);
      setPreview(null);
      return;
    }
    const view = parseOpeningPreview(body);
    setPreview(view === null ? null : { asked, view });
  };

  const post = async () => {
    if (current === null) return;
    setPending(true);
    setError(null);
    const { body } = await client.call('set_opening_balances', {
      ...question,
      idempotencyKey: key,
      ...(current.previewSha256 !== null ? { expectPreviewSha256: current.previewSha256 } : {}),
    });
    setPending(false);
    if (isErr(body)) {
      setError(body);
      return;
    }
    onPosted();
  };

  const invalid = new Set(totals.invalid);
  const amountCell = (side: keyof DraftRow, label: string) => (a: ChartAccount) => (
    <input
      className="field t-money opening-amount"
      inputMode="decimal"
      aria-label={`${a.number} ${a.name}: ${label}`}
      aria-invalid={invalid.has(a.id) || undefined}
      value={draft[a.id]?.[side] ?? ''}
      onChange={(e) => edit(a.id, side, e.target.value)}
    />
  );
  const columns: DataTableColumn<ChartAccount>[] = [
    { key: 'number', header: t('openingBalance.account'), render: (a) => a.number },
    { key: 'name', name: true, header: t('openingBalance.name'), render: (a) => a.name },
    { key: 'debit', header: t('openingBalance.debit'), numeric: true, render: amountCell('debit', t('openingBalance.debit')) },
    { key: 'credit', header: t('openingBalance.credit'), numeric: true, render: amountCell('credit', t('openingBalance.credit')) },
  ];
  const groups: DataTableGroup<ChartAccount>[] = BALANCE_TYPES.map((type) => ({
    key: type,
    header: t(TYPE_LABEL[type]),
    rows: accounts.filter((a) => a.type === type),
  })).filter((g) => g.rows.length > 0);

  const canPreview = totals.lines.length > 0 && totals.invalid.length === 0 && !pending;

  return (
    <div className="opening-mode">
      <DataTable columns={columns} groups={groups} rowKey={(a) => a.id} caption={t('openingBalance.modeEnter')} />
      <RunningTotals
        debitMinor={totals.debitMinor}
        creditMinor={totals.creditMinor}
        currency={currency}
        hint={hint}
        differenceAccount={differenceAccount}
        onUseHint={onUseHint}
      />
      <div className="opening-actions">
        <button type="button" className="btn btn--secondary" disabled={!canPreview} onClick={() => void runPreview()}>
          {t('openingBalance.preview')}
        </button>
        <PostButton verb="set_opening_balances" disabled={current === null} pending={pending} onPost={() => void post()} />
      </div>
      {error !== null && <ErrorBanner error={error} message={refusalLine(t, error, currency)} />}
      {current !== null && (
        <div className="opening-preview" role="region" aria-label={t('openingBalance.previewTitle', { date: formatDate(current.asOf) })}>
          <h2 className="opening-subtitle">{t('openingBalance.previewTitle', { date: formatDate(current.asOf) })}</h2>
          <PositionTable lines={current.lines} currency={current.baseCurrency} caption={t('openingBalance.previewTitle', { date: formatDate(current.asOf) })} t={t} />
        </div>
      )}
    </div>
  );
}

const ROLE_LABEL: Record<MappingRole, string> = {
  account: 'openingBalance.roleAccount',
  name: 'openingBalance.roleName',
  balance: 'openingBalance.roleBalance',
  debit: 'openingBalance.roleDebit',
  credit: 'openingBalance.roleCredit',
};

/** Import a balance list: read the file in the engine, map its columns, preview, book. */
function ImportPosition({ asOf, reference, differenceAccount, currency, hint, onUseHint, onPosted }: SharedProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [fileName, setFileName] = useState<string | null>(null);
  const [contentBase64, setContentBase64] = useState<string | null>(null);
  const [file, setFile] = useState<ImportFile | null>(null);
  const [mapping, setMapping] = useState<ImportMapping>({});
  const [preview, setPreview] = useState<{ asked: string; view: ImportPreview } | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [pending, setPending] = useState(false);

  const read = async (base64: string, sheet?: string) => {
    if (workspaceId === null) return;
    setPending(true);
    setError(null);
    setPreview(null);
    const { body } = await client.call('read_opening_import_file', { workspaceId, contentBase64: base64, ...(sheet !== undefined ? { sheet } : {}) });
    setPending(false);
    if (isErr(body)) {
      setError(body);
      setFile(null);
      return;
    }
    const parsed = parseImportFile(body);
    setFile(parsed);
    setMapping(parsed?.suggestedMapping ?? {});
  };

  const onFiles = async (files: File[]) => {
    const picked = files[0];
    if (picked === undefined) return;
    const base64 = base64Of(new Uint8Array(await picked.arrayBuffer()));
    setFileName(picked.name);
    setContentBase64(base64);
    await read(base64);
  };

  const question = useMemo(
    () => ({
      workspaceId,
      mapping: cleanMapping(mapping),
      rows: file?.rows ?? [],
      asOf,
      ...(differenceAccount !== '' ? { differenceAccount } : {}),
      ...(reference !== '' ? { reference } : {}),
    }),
    [workspaceId, mapping, file, asOf, differenceAccount, reference],
  );
  const asked = JSON.stringify(question);
  const key = useIdempotencyKey(question);
  const current = preview !== null && preview.asked === asked ? preview.view : null;

  const runPreview = async () => {
    setPending(true);
    setError(null);
    const { body } = await client.call('preview_opening_import', question);
    setPending(false);
    if (isErr(body)) {
      setError(body);
      setPreview(null);
      return;
    }
    const view = parseImportPreview(body);
    setPreview(view === null ? null : { asked, view });
  };

  const post = async () => {
    if (current === null) return;
    setPending(true);
    setError(null);
    const { body } = await client.call('import_opening_balances', {
      ...question,
      idempotencyKey: key,
      ...(current.previewSha256 !== null ? { expectPreviewSha256: current.previewSha256 } : {}),
    });
    setPending(false);
    if (isErr(body)) {
      setError(body);
      return;
    }
    onPosted();
  };

  const columnOptions: SelectOption[] = [{ value: '', label: t('openingBalance.noColumn') }, ...(file?.headers ?? []).map((h) => ({ value: h, label: h }))];
  const postable = current !== null && current.unmapped.length === 0 && (current.differenceMinor === 0 || differenceAccount !== '');
  const importColumns: DataTableColumn<ImportPreviewLine & { unmapped: boolean }>[] = [
    {
      key: 'account',
      header: t('openingBalance.account'),
      render: (l) => (l.unmapped ? <span className="opening-unmapped">{l.account} <span className="opening-tag">{t('openingBalance.unmapped')}</span></span> : l.account),
    },
    { key: 'debit', header: t('openingBalance.debit'), numeric: true, render: (l) => (l.debitMinor > 0 ? formatMoney(l.debitMinor, currency) : '') },
    { key: 'credit', header: t('openingBalance.credit'), numeric: true, render: (l) => (l.creditMinor > 0 ? formatMoney(l.creditMinor, currency) : '') },
  ];

  return (
    <div className="opening-mode">
      <FileDrop onFiles={(files) => void onFiles(files)} accept=".csv,.txt,.xlsx" label={t('openingBalance.fileLabel')} />
      {fileName !== null && file !== null && (
        <div className="opening-mapping">
          <p className="opening-file">
            {fileName} <span className="t-num">{t('openingBalance.rowCount', { count: file.rowCount })}</span>
          </p>
          {file.sheets.length > 1 && (
            <Field label={t('openingBalance.sheet')} size="name">
              <Select
                value={file.sheet ?? file.sheets[0] ?? ''}
                onChange={(sheet) => contentBase64 !== null && void read(contentBase64, sheet)}
                options={file.sheets.map((s) => ({ value: s, label: s }))}
                ariaLabel={t('openingBalance.sheet')}
              />
            </Field>
          )}
          <div className="opening-roles">
            {MAPPING_ROLES.map((role) => (
              <Field key={role} label={t(ROLE_LABEL[role])} size="name">
                <Select
                  value={mapping[role] ?? ''}
                  onChange={(column) => setMapping((m) => ({ ...m, [role]: column }))}
                  options={columnOptions}
                  ariaLabel={t(ROLE_LABEL[role])}
                />
              </Field>
            ))}
          </div>
          <div className="opening-actions">
            <button type="button" className="btn btn--secondary" disabled={pending || mapping.account === undefined || mapping.account === ''} onClick={() => void runPreview()}>
              {t('openingBalance.preview')}
            </button>
            <PostButton verb="import_opening_balances" disabled={!postable} pending={pending} onPost={() => void post()} />
          </div>
        </div>
      )}
      {error !== null && <ErrorBanner error={error} message={refusalLine(t, error, currency)} />}
      {current !== null && (
        <div className="opening-preview" role="region" aria-label={t('openingBalance.previewTitle', { date: formatDate(asOf) })}>
          <h2 className="opening-subtitle">{t('openingBalance.previewTitle', { date: formatDate(asOf) })}</h2>
          <DataTable
            columns={importColumns}
            rows={[...current.lines.map((l) => ({ ...l, unmapped: false })), ...current.unmapped.map((l) => ({ ...l, unmapped: true }))]}
            rowKey={(l) => `${l.unmapped ? 'u' : 'm'}-${l.account}`}
            caption={t('openingBalance.previewTitle', { date: formatDate(asOf) })}
            footer={[
              { key: 'account', content: t('openingBalance.total') },
              { key: 'debit', content: formatMoney(current.totalDebitMinor, currency) },
              { key: 'credit', content: formatMoney(current.totalCreditMinor, currency) },
            ]}
          />
          <RunningTotals
            debitMinor={current.totalDebitMinor}
            creditMinor={current.totalCreditMinor}
            currency={currency}
            hint={hint}
            differenceAccount={differenceAccount}
            onUseHint={onUseHint}
          />
        </div>
      )}
    </div>
  );
}

export default OpeningBalance;
