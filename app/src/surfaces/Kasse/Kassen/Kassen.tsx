/**
 * D243 R06, the Kassen tab of the Kasse surface (layout A, "Liste mit Zeile"): the Kassen of this book as a list,
 * a row opens its detail (name, kind, currency, account, cost centre, float, archive), a new Kasse, the transfer
 * between two Kassen, and the Arbeitsanweisung (R07). A settings-like screen: the workspace keys that decide
 * what is offered (`cash.registers`, `cash.foreign_currency`, `cash.register_cost_center`) live on the settings
 * screen; this tab only reads them to leave out what is off.
 *
 * Money is the engine's: the tab formats integer Rappen, it adds nothing up. Every write carries a fresh
 * idempotency key; every refusal is the engine's, worded through `refusalText`.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useI18n, formatDate } from '../../../i18n';
import { useClient } from '../../../lib/client-context';
import { isErr, type Err } from '../../../lib/client';
import { useOneWrite } from '../useOneWrite';
import { CAP, useCan } from '../../../lib/capabilities';
import { DataTable } from '../../../components/DataTable';
import { useTableList, type TableColumn } from '../../../components/TableList';
import { DetailDrawer } from '../../../components/DetailDrawer';
import { Field } from '../../../components/Field';
import { Select } from '../../../components/Select';
import { IconButton } from '../../../components/IconButton';
import { DateField } from '../../../components/DateField';
import { EmptyState, ErrorBanner, PermissionDenied, Skeleton, refusalText } from '../../../components/states';
import './Kassen.css';
import '../phone.css';
import { Status } from '../../../components/Status';
import { KasseAmount } from '../Kassenbuch/KasseAmount';
import { OwnCurrency } from '../OwnCurrency';
import { bookToday } from '../../../lib/bookDay';

export interface KasseDto {
  id: string;
  implicit: boolean;
  name: string;
  kind: 'till' | 'safe';
  currency: string;
  ledgerAccountId: string;
  ledgerAccountNumber: string;
  ledgerAccountName: string;
  costCenterId: string | null;
  floatMinor: number;
  isDefault: boolean;
  archived: boolean;
}

interface CostCenterDto {
  id: string;
  code: string;
  name: string;
}

interface Offered {
  several: boolean;
  foreign: boolean;
  costCenter: 'none' | 'optional' | 'required';
}


/** A typed amount ("200", "1'234.50") as integer minor units, or null. Exact: never through a float. */
export function parseMinor(raw: string): number | null {
  const cleaned = raw.trim().replace(/[\s']/g, '');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (match === null) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

const todayIso = () => bookToday();
const kasseKey = (k: KasseDto): string => k.id;
const NO_REGISTERS: KasseDto[] = [];

export function Kassen({
  workspaceId,
  balances,
  lastCounts,
}: {
  workspaceId: string;
  /** Each Kasse's balance up to today (the page's read), for the Bestand column. */
  balances?: Record<string, number>;
  /** Each Kasse's last count (the page's read), for the Zustand column. */
  lastCounts?: Readonly<Record<string, { businessDay: string; differenceMinor: number; confirmed: boolean }>>;
}) {
  const { t } = useI18n();
  const client = useClient();
  const canRead = useCan(CAP.cashRead);
  const canSetup = useCan(CAP.manageChart);
  const canEnter = useCan(CAP.cashEnter);
  const [registers, setRegisters] = useState<KasseDto[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [offered, setOffered] = useState<Offered>({ several: false, foreign: false, costCenter: 'none' });
  const [costCenters, setCostCenters] = useState<CostCenterDto[]>([]);
  const [loadError, setLoadError] = useState<Err | null>(null);
  const [open, setOpen] = useState<KasseDto | 'new' | 'transfer' | 'procedure' | null>(null);

  const load = useCallback(async () => {
    const { body } = await client.call('list_cash_registers', { workspaceId, includeArchived: showArchived });
    if (isErr(body)) {
      setLoadError(body);
      return;
    }
    setLoadError(null);
    setRegisters((body as unknown as { registers: KasseDto[] }).registers);
  }, [client, workspaceId, showArchived]);

  const loadOffered = useCallback(async () => {
    const read = async (key: string): Promise<unknown> => {
      const { body } = await client.call('settings_get', { workspaceId, key });
      return isErr(body) ? undefined : (body as unknown as { setting?: { value?: unknown } }).setting?.value;
    };
    const [registersMode, foreign, cc] = await Promise.all([read('cash.registers'), read('cash.foreign_currency'), read('cash.register_cost_center')]);
    const costCenter = cc === 'optional' || cc === 'required' ? cc : 'none';
    setOffered({ several: registersMode === 'several', foreign: foreign === 'on', costCenter });
    if (costCenter !== 'none') {
      const { body } = await client.call('list_cost_centers', { workspaceId });
      if (!isErr(body)) setCostCenters((body as unknown as { costCenters: CostCenterDto[] }).costCenters);
    }
  }, [client, workspaceId]);

  useEffect(() => {
    if (canRead) void load();
  }, [load, canRead]);
  useEffect(() => {
    if (canRead) void loadOffered();
  }, [loadOffered, canRead]);

  // The Währung only when the Kassen differ in it: a column that repeats CHF on every row says nothing.
  const severalCurrencies = new Set((registers ?? []).map((r) => r.currency)).size > 1;
  const columns = useMemo<TableColumn<KasseDto>[]>(() => {
    const kindWord = (k: KasseDto) => t(`kassen.kind.${k.kind}`);
    const named = (k: KasseDto) => (k.isDefault ? `${k.name} · ${t('kassen.default')}` : k.name);
    // The Zustand, glyph and word: archived, a count waiting for its confirmation, the last count, or none yet.
    const stateOf = (k: KasseDto): { kind: 'inactive' | 'neutral' | 'warn' | 'success'; label: string } => {
      const last = lastCounts?.[k.id];
      if (k.archived) return { kind: 'inactive', label: t('kassen.archived') };
      if (last === undefined) return { kind: 'neutral', label: t('kassen.state.never') };
      if (!last.confirmed) return { kind: 'warn', label: t('kassen.state.confirm', { day: formatDate(last.businessDay) }) };
      return { kind: 'success', label: t('kassen.state.counted', { day: formatDate(last.businessDay) }) };
    };
    return [
      { key: 'name', header: t('kassen.col.name'), name: true, value: named, render: (k) => <span data-ph="a">{named(k)}</span> },
      { key: 'kind', header: t('kassen.col.kind'), kind: 'category', value: kindWord },
      {
        key: 'account',
        header: t('kassen.col.account'),
        kind: 'account',
        value: (k) => ({ number: k.ledgerAccountNumber, name: k.ledgerAccountName }),
        render: (k) => <span data-ph="c">{`${k.ledgerAccountNumber} ${k.ledgerAccountName}`}</span>,
      },
      ...(severalCurrencies ? [{ key: 'currency', header: t('kassen.col.currency'), kind: 'category' as const, value: (k: KasseDto) => k.currency }] : []),
      // At phone width the Bestand stands on line 1 (the Wechselgeld when the page has no balances), phone.css.
      // Each Kasse's figures are in that Kasse's currency.
      {
        key: 'float',
        header: t('kassen.col.float'),
        kind: 'amount',
        value: (k) => ({ minor: k.floatMinor, currency: k.currency }),
        render: (k) => {
          const amount = <KasseAmount minor={k.floatMinor} currency={k.currency} />;
          return balances === undefined ? (
            <span data-ph="b">
              <OwnCurrency>{amount}</OwnCurrency>
            </span>
          ) : (
            amount
          );
        },
      },
      ...(balances !== undefined
        ? [
            {
              key: 'balance',
              header: t('kassen.col.balance'),
              kind: 'amount' as const,
              value: (k: KasseDto) => (balances[k.id] !== undefined ? { minor: balances[k.id] as number, currency: k.currency } : null),
              render: (k: KasseDto) =>
                balances[k.id] !== undefined ? (
                  <span data-ph="b">
                    <OwnCurrency>
                      <KasseAmount minor={balances[k.id] as number} currency={k.currency} />
                    </OwnCurrency>
                  </span>
                ) : (
                  ''
                ),
            },
          ]
        : []),
      {
        // At phone width it takes a line of its own under the account (`e`): the two never share one line.
        key: 'state',
        header: t('kassen.col.state'),
        kind: 'status',
        value: (k) => stateOf(k).label,
        render: (k) => (
          <span data-ph="e">
            <Status {...stateOf(k)} />
          </span>
        ),
      },
    ];
  }, [t, balances, lastCounts, severalCurrencies]);
  const list = useTableList<KasseDto>({ id: 'kasse-registers', columns, rows: registers ?? NO_REGISTERS, rowKey: kasseKey, loads: 'all' });

  if (!canRead) return <PermissionDenied body={t('kassen.denied')} />;

  const live = (registers ?? []).filter((r) => !r.archived);
  const toolbar = (
    <div className="kassen__toolbar">
      {canSetup && (offered.several || live.length === 0) ? <IconButton icon="add" name={t('kassen.add')} context={t('kassen.addContext')} onClick={() => setOpen('new')} /> : null}
      {canEnter && live.length >= 2 ? (
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => setOpen('transfer')}>
          {t('kassen.transfer')}
        </button>
      ) : null}
      <IconButton icon="open" name={t('kassen.procedure')} context={t('kassen.procedureContext')} onClick={() => setOpen('procedure')} />
      <IconButton
        icon={showArchived ? 'hide' : 'show'}
        name={showArchived ? t('kassen.hideArchived') : t('kassen.showArchived')}
        context={t('kassen.archivedContext')}
        aria-pressed={showArchived}
        onClick={() => setShowArchived((v) => !v)}
      />
    </div>
  );

  let body;
  if (registers === null && loadError !== null) body = <ErrorBanner context="read" error={loadError} onRetry={() => void load()} />;
  else if (registers === null) body = <Skeleton rows={3} labelKey="kassen.loading" />;
  else if (registers.length === 0) body = (
      <EmptyState
        title={t('kassen.empty.title')}
        hint={t('kassen.empty.hint')}
        {...(canSetup ? { action: { label: t('kassen.add'), onClick: () => setOpen('new') } } : {})}
      />
    );
  else
    body = (
      <DataTable<KasseDto>
        list={list}
        caption={t('kassen.title')}
        onRowClick={(k) => setOpen(k)}
        rowLabel={(k) => k.name}
      />
    );

  const reload = () => {
    setOpen(null);
    void load();
  };

  return (
    <section className="kassen kasse-ph" aria-labelledby="kassen-title">
      <div className="kassen__head">
        <h2 id="kassen-title" className="kassen__title visually-hidden">
          {t('kassen.title')}
        </h2>
        {toolbar}
      </div>
      {body}
      {open === 'new' && (
        <KasseDrawer workspaceId={workspaceId} kasse={null} offered={offered} costCenters={costCenters} canSetup={canSetup} onClose={() => setOpen(null)} onSaved={reload} />
      )}
      {open !== null && typeof open === 'object' && (
        <KasseDrawer workspaceId={workspaceId} kasse={open} offered={offered} costCenters={costCenters} canSetup={canSetup} onClose={() => setOpen(null)} onSaved={reload} />
      )}
      {open === 'transfer' && <TransferDrawer workspaceId={workspaceId} registers={live} onClose={() => setOpen(null)} onSaved={reload} />}
      {open === 'procedure' && <ProcedureDrawer workspaceId={workspaceId} onClose={() => setOpen(null)} />}
    </section>
  );
}

function KasseDrawer({
  workspaceId,
  kasse,
  offered,
  costCenters,
  canSetup,
  onClose,
  onSaved,
}: {
  workspaceId: string;
  kasse: KasseDto | null;
  offered: Offered;
  costCenters: CostCenterDto[];
  canSetup: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(kasse?.name ?? '');
  const [kind, setKind] = useState<'till' | 'safe'>(kasse?.kind ?? 'till');
  const [currency, setCurrency] = useState(kasse?.currency ?? '');
  const [accountNumber, setAccountNumber] = useState('');
  const [float, setFloat] = useState(kasse === null ? '' : (kasse.floatMinor / 100).toFixed(2));
  const [costCenterId, setCostCenterId] = useState(kasse?.costCenterId ?? '');
  const [error, setError] = useState<Err | null>(null);
  const { busy, send } = useOneWrite();
  const floatMinor = float.trim() === '' ? undefined : parseMinor(float);
  const ready = canSetup && name.trim().length > 0 && floatMinor !== null && !(kasse?.archived ?? false);

  async function run(action: string, input: Record<string, unknown>) {
    setError(null);
    const res = await send(action, { workspaceId, ...input });
    if (res === null) return;
    const { body } = res;
    if (isErr(body)) {
      setError(body);
      return;
    }
    onSaved();
  }

  const save = () =>
    kasse === null
      ? run('create_cash_register', {
          name: name.trim(),
          kind,
          ...(currency.trim() !== '' ? { currency: currency.trim().toUpperCase() } : {}),
          ...(accountNumber.trim() !== '' ? { accountNumber: accountNumber.trim() } : {}),
          ...(floatMinor !== undefined && floatMinor !== null ? { floatMinor } : {}),
          ...(costCenterId !== '' ? { costCenterId } : {}),
        })
      : run('update_cash_register', {
          registerId: kasse.id,
          name: name.trim(),
          ...(floatMinor !== undefined && floatMinor !== null ? { floatMinor } : {}),
          ...(offered.costCenter !== 'none' ? { costCenterId: costCenterId === '' ? null : costCenterId } : {}),
        });

  const archive = () => kasse !== null && run(kasse.archived ? 'unarchive_cash_register' : 'archive_cash_register', { registerId: kasse.id });

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={kasse === null ? t('kassen.drawer.newTitle') : kasse.name}
      closeLabel={t('kassen.drawer.close')}
      footer={
        <>
          {kasse !== null && !kasse.isDefault && canSetup ? (
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void archive()}>
              {kasse.archived ? t('kassen.drawer.unarchive') : t('kassen.drawer.archive')}
            </button>
          ) : null}
          <button type="button" className="btn btn--secondary" disabled={!ready || busy} onClick={() => void save()}>
            {t('kassen.drawer.save')}
          </button>
        </>
      }
    >
      <div className="form-stack">
        <Field label={t('kassen.field.name')}>
          <input className="field" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} disabled={!canSetup} required />
        </Field>
        {kasse === null ? (
          <>
            {offered.several ? (
              <Field label={t('kassen.field.kind')}>
                <Select value={kind} onChange={(v) => setKind(v === 'safe' ? 'safe' : 'till')} options={(['till', 'safe'] as const).map((k) => ({ value: k, label: t(`kassen.kind.${k}`) }))} />
              </Field>
            ) : null}
            {offered.foreign ? (
              <Field label={t('kassen.field.currency')} info={t('kassen.field.currencyInfo')}>
                <input className="field" value={currency} maxLength={3} onChange={(e) => setCurrency(e.target.value)} />
              </Field>
            ) : null}
            <Field label={t('kassen.field.accountNumber')} info={t('kassen.field.accountInfo')}>
              <input className="field" inputMode="numeric" value={accountNumber} maxLength={6} onChange={(e) => setAccountNumber(e.target.value)} />
            </Field>
          </>
        ) : (
          <dl className="kassen__facts">
            <dt>{t('kassen.col.kind')}</dt>
            <dd>{t(`kassen.kind.${kasse.kind}`)}</dd>
            <dt>{t('kassen.col.account')}</dt>
            <dd>{`${kasse.ledgerAccountNumber} ${kasse.ledgerAccountName}`}</dd>
            <dt>{t('kassen.col.currency')}</dt>
            <dd>{kasse.currency}</dd>
          </dl>
        )}
        <Field label={t('kassen.field.float')} info={t('kassen.field.floatInfo')}>
          <input className="field t-num" inputMode="decimal" value={float} onChange={(e) => setFloat(e.target.value)} disabled={!canSetup} />
        </Field>
        {offered.costCenter !== 'none' ? (
          <Field label={t('kassen.field.costCenter')}>
            <Select
              value={costCenterId}
              onChange={setCostCenterId}
              placeholder={t('kassen.field.noCostCenter')}
              options={[{ value: '', label: t('kassen.field.noCostCenter') }, ...costCenters.map((c) => ({ value: c.id, label: `${c.code} ${c.name}` }))]}
            />
          </Field>
        ) : null}
        {error !== null && (
          <p className="status-line status-error" role="alert">
            {refusalText(t, error, { own: 'kassen.refusal' })}
          </p>
        )}
      </div>
    </DetailDrawer>
  );
}

function TransferDrawer({ workspaceId, registers, onClose, onSaved }: { workspaceId: string; registers: KasseDto[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useI18n();
  const first = registers[0];
  const second = registers.find((r) => r.id !== first?.id && r.currency === first?.currency);
  const [from, setFrom] = useState(first?.id ?? '');
  const [to, setTo] = useState(second?.id ?? '');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState<string | null>(todayIso());
  const [text, setText] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [warning, setWarning] = useState(false);
  const { busy, send } = useOneWrite();
  const amountMinor = parseMinor(amount);
  const ready = from !== '' && to !== '' && from !== to && amountMinor !== null && amountMinor > 0 && date !== null;
  const options = registers.map((r) => ({ value: r.id, label: `${r.name} (${r.currency})` }));

  async function save() {
    setError(null);
    const res = await send('transfer_cash', {
      workspaceId,
      fromRegisterId: from,
      toRegisterId: to,
      amountMinor,
      date,
      ...(text.trim() !== '' ? { text: text.trim() } : {}),
    });
    if (res === null) return;
    const { body } = res;
    if (isErr(body)) {
      setError(body);
      return;
    }
    const warnings = (body as unknown as { warnings?: string[] }).warnings ?? [];
    if (warnings.includes('source_negative') && !warning) {
      setWarning(true);
      return;
    }
    onSaved();
  }

  return (
    <DetailDrawer
      open
      onClose={warning ? onSaved : onClose}
      title={t('kassen.transfer')}
      closeLabel={t('kassen.drawer.close')}
      footer={
        warning ? (
          <button type="button" className="btn btn--secondary" onClick={onSaved}>
            {t('kassen.drawer.done')}
          </button>
        ) : (
          <button type="button" className="btn btn--primary" disabled={!ready || busy} onClick={() => void save()}>
            {t('kassen.transferSave')}
          </button>
        )
      }
    >
      <div className="form-stack">
        <Field label={t('kassen.field.from')}>
          <Select value={from} onChange={setFrom} options={options} />
        </Field>
        <Field label={t('kassen.field.to')}>
          <Select value={to} onChange={setTo} options={options.filter((o) => o.value !== from)} placeholder={t('kassen.field.choose')} />
        </Field>
        <Field label={t('kassen.field.amount')}>
          <input className="field t-num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label={t('kassen.field.date')}>
          <DateField draft value={date} onChange={setDate} ariaLabel={t('kassen.field.date')} />
        </Field>
        <Field label={t('kassen.field.text')}>
          <input className="field" value={text} maxLength={200} onChange={(e) => setText(e.target.value)} />
        </Field>
        {warning ? (
          <p className="status-line" role="status">
            {t('kassen.negativeWarning')}
          </p>
        ) : null}
        {error !== null && (
          <p className="status-line status-error" role="alert">
            {refusalText(t, error, { own: 'kassen.refusal' })}
          </p>
        )}
      </div>
    </DetailDrawer>
  );
}

function ProcedureDrawer({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) {
  const { t, locale } = useI18n();
  const client = useClient();
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<Err | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      const { body } = await client.call('cash_procedure', { workspaceId, lang: locale === 'en' ? 'en' : 'de-CH' });
      if (!live) return;
      if (isErr(body)) setError(body);
      else setText((body as unknown as { text: string }).text);
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, locale]);

  return (
    <DetailDrawer open onClose={onClose} title={t('kassen.procedure')} closeLabel={t('kassen.drawer.close')}>
      {error !== null ? (
        <p className="status-line status-error" role="alert">
          {refusalText(t, error, { own: 'kassen.refusal' })}
        </p>
      ) : text === null ? (
        <Skeleton rows={6} labelKey="kassen.loading" />
      ) : (
        <pre className="kassen__procedure">{text}</pre>
      )}
    </DetailDrawer>
  );
}

export default Kassen;
