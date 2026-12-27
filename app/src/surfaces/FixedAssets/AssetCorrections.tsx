/**
 * D241 (area 11 Anlagen, slice AN4): the two corrections an asset row opens, each behind its own setting
 * (off by default, D172), each with the reason the engine requires and audits.
 *
 *  - an-meth-change: `asset_method_change` changes the method, useful life or degressive rate from a period
 *    on (posted months stay as posted); `asset_method_change_list` is the row's history of such changes.
 *  - an-ch-extra: `asset_extra_depreciation` books a Zusatzabschreibung (stille Reserven, OR 960a Abs. 4) or a
 *    Wertberichtigung (OR 960a Abs. 3), one balanced entry Dr expense / Cr accumulated. Its undo is
 *    `asset_transaction_reverse` from the asset's Transaktionen, like every other financial event.
 *  - an-ch-ersatz: the same drawer's third kind, an Ersatzbeschaffung (`kind: 'replacement'`), names the disposed
 *    asset whose hidden reserves move onto this one (`replacementOfAssetId`).
 *  - an-stamm-split: `asset_split` makes two assets of one (setting `assets.split`); the drawer reads both parts
 *    back with `asset_get`. Its undo is Stornieren on the `split_out` row.
 *
 * Every figure comes from the engine; the preview names the accounts the asset already carries. A refusal is
 * said as a sentence on its field or in the banner, never as the raw code.
 */
import { MonthField } from '../../components/MonthField';
import { DateField } from '../../components/DateField';
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { takesRate, takesUnits, withStored } from './storedValue';
import { isErr, type Err } from '../../lib/client';
import { formatMoney, useT } from '../../i18n';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Segmented } from '../../components/Segmented';
import { IconButton } from '../../components/IconButton';
import { DetailDrawer } from '../../components/DetailDrawer';
import { ErrorBanner } from '../../components/states';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import type { Asset } from './AssetRegister';
import { bookThisMonth, bookToday } from '../../lib/bookDay';

const money = (rappen: number): string => formatMoney(rappen, 'CHF');
const newKey = () => crypto.randomUUID();
const METHODS = ['straight_line', 'declining_balance', 'units_of_production', 'none'] as const;

/** The refusals of the corrections that have their own sentence; anything else is the shared banner text. */
const REFUSALS = [
  'setting_off',
  'below_residual',
  'period_already_processed',
  'invalid_transition',
  'invalid_method',
  'method_disabled',
  'invalid_useful_life',
  'missing_declining_rate',
  'invalid_declining_rate',
  'missing_units_estimate',
  'invalid_total_units',
  'invalid_account_type',
] as const;

/** D241: the surface sentence for a correction refusal, or undefined for the shared banner text. */
export function correctionRefusalKey(error: Err | null): string | undefined {
  if (error === null) return undefined;
  const code = String(error.error ?? '');
  if (code === 'invalid_input' && (error as { reason?: unknown }).reason === 'nothing_changes') return 'assets.correction.refusal.nothing_changes';
  if (code === 'invalid_input' && (error as { reason?: unknown }).reason === 'before_acquisition') return 'assets.correction.refusal.before_acquisition';
  return (REFUSALS as readonly string[]).includes(code) ? `assets.correction.refusal.${code}` : undefined;
}

/** The sentence for a refusal about the depreciation start, said on its field. */
function startRefusalKey(error: Err | null): string | undefined {
  if (error === null) return undefined;
  if (error.error === 'life_start_required') return 'assets.correction.refusal.life_start_required';
  if ((error as { field?: unknown }).field !== 'depreciationStartDate') return undefined;
  return (error as { reason?: unknown }).reason === 'after_takeover' ? 'assets.correction.refusal.after_takeover' : 'assets.correction.refusal.invalid_start';
}

/** The month after `YYYY-MM`. */
export function nextMonth(period: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (m === null) return period;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
}

/** The first period a change may take effect from: the month after the last charged one, else this month. */
export function firstOpenPeriod(lastDepreciationPeriod: string | null | undefined, today: string = bookThisMonth()): string {
  if (typeof lastDepreciationPeriod === 'string' && /^\d{4}-\d{2}$/.test(lastDepreciationPeriod)) {
    const next = nextMonth(lastDepreciationPeriod);
    return next > today ? next : today;
  }
  return today;
}

/** One row of `asset_method_change_list`. */
export interface MethodChangeRow {
  id: string;
  effectivePeriod: string;
  oldMethod: string;
  newMethod: string;
  oldUsefulLifeMonths: number | null;
  newUsefulLifeMonths: number | null;
  oldDecliningRateBp: number | null;
  newDecliningRateBp: number | null;
  oldTotalEstimatedUnits: number | null;
  newTotalEstimatedUnits: number | null;
  reason: string;
}

const numOrNull = (v: unknown): number | null => (typeof v === 'number' ? v : null);

export function parseMethodChanges(body: unknown): MethodChangeRow[] {
  const rows = (body as { changes?: unknown })?.changes;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.id === 'string')
    .map((r) => ({
      id: String(r.id),
      effectivePeriod: String(r.effectivePeriod ?? ''),
      oldMethod: String(r.oldMethod ?? ''),
      newMethod: String(r.newMethod ?? ''),
      oldUsefulLifeMonths: numOrNull(r.oldUsefulLifeMonths),
      newUsefulLifeMonths: numOrNull(r.newUsefulLifeMonths),
      oldDecliningRateBp: numOrNull(r.oldDecliningRateBp),
      newDecliningRateBp: numOrNull(r.newDecliningRateBp),
      oldTotalEstimatedUnits: numOrNull(r.oldTotalEstimatedUnits),
      newTotalEstimatedUnits: numOrNull(r.newTotalEstimatedUnits),
      reason: String(r.reason ?? ''),
    }));
}

type T = ReturnType<typeof useT>;

/** "Degressive Abschreibung · 60 Monate · 40 %": the values a change moves between, only those it has. */
export function methodSummary(t: T, method: string, life: number | null, rateBp: number | null, units: number | null = null): string {
  const parts = [t(`assets.method.${method}`)];
  if (life !== null && method !== 'none') parts.push(t('assets.correction.months', { n: String(life) }));
  if (rateBp !== null && takesRate(method)) parts.push(t('assets.correction.rate', { pct: String(rateBp / 100) }));
  if (units !== null && takesUnits(method)) parts.push(t('assets.correction.units', { n: String(units) }));
  return parts.join(' · ');
}

/** The row detail's history of method changes; nothing while there is none. */
export function MethodChangeHistory({ workspaceId, asset }: { workspaceId: string; asset: Asset }) {
  const t = useT();
  const client = useClient();
  const [rows, setRows] = useState<MethodChangeRow[]>([]);
  useEffect(() => {
    let live = true;
    void client.call('asset_method_change_list', { workspaceId, assetId: asset.id }).then((res) => {
      if (live) setRows(isErr(res.body) ? [] : parseMethodChanges(res.body));
    });
    return () => {
      live = false;
    };
    // The asset's current values are in the deps so a change just made shows at once.
  }, [client, workspaceId, asset.id, asset.depreciationMethod, asset.usefulLifeMonths, asset.decliningRateBp, asset.totalEstimatedUnits]);
  if (rows.length === 0) return null;
  return (
    <section className="fa-method-history" aria-label={t('assets.correction.history')}>
      <h4 className="fa-drawer-subtitle">{t('assets.correction.history')}</h4>
      <ul>
        {rows.map((r) => (
          <li key={r.id}>
            <span className="fa-code">{t('assets.correction.from', { period: r.effectivePeriod })}</span>{' '}
            {methodSummary(t, r.oldMethod, r.oldUsefulLifeMonths, r.oldDecliningRateBp, r.oldTotalEstimatedUnits)} {'→'}{' '}
            {methodSummary(t, r.newMethod, r.newUsefulLifeMonths, r.newDecliningRateBp, r.newTotalEstimatedUnits)}
            <span className="fa-dim"> · {r.reason}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface DrawerProps {
  asset: Asset;
  workspaceId: string;
  canPost: boolean;
  onClose: () => void;
  /** Called after the engine took the change; the register re-reads its list. */
  onDone: () => void | Promise<void>;
}

/** an-meth-change: method, useful life or rate from a period on, with the required reason. */
export function MethodChangeDrawer({ asset, workspaceId, canPost, onClose, onDone }: DrawerProps) {
  const t = useT();
  const client = useClient();
  const [period, setPeriod] = useState(() => firstOpenPeriod(asset.lastDepreciationPeriod));
  const [method, setMethod] = useState<string>(asset.depreciationMethod);
  const [life, setLife] = useState(asset.usefulLifeMonths === null ? '' : String(asset.usefulLifeMonths));
  const [ratePct, setRatePct] = useState(asset.decliningRateBp === null ? '' : String(asset.decliningRateBp / 100));
  const [units, setUnits] = useState(typeof asset.totalEstimatedUnits === 'number' ? String(asset.totalEstimatedUnits) : '');
  const [reason, setReason] = useState('');
  // Asked only once the engine needs it: an asset taken over whose start nobody stated.
  const [start, setStart] = useState<string | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);

  const asksStart = start !== null && method === 'straight_line';
  const lifeMonths = life.trim() === '' ? null : Number(life.trim());
  const rateBp = ratePct.trim() === '' ? null : Math.round(Number(ratePct.trim()) * 100);
  const totalUnits = units.trim() === '' ? null : Number(units.trim());
  const valid =
    /^\d{4}-\d{2}$/.test(period) &&
    reason.trim() !== '' &&
    (!asksStart || start !== '') &&
    (method === 'none' || (lifeMonths !== null && Number.isInteger(lifeMonths) && lifeMonths > 0)) &&
    (method !== 'declining_balance' || (rateBp !== null && Number.isFinite(rateBp) && rateBp > 0)) &&
    (!takesUnits(method) || (totalUnits !== null && Number.isSafeInteger(totalUnits) && totalUnits > 0));

  const submit = async () => {
    setBusy(true);
    setError(null);
    const res = await client.call('asset_method_change', {
      workspaceId,
      assetId: asset.id,
      effectivePeriod: period,
      depreciationMethod: method,
      ...(method === 'none' ? {} : { usefulLifeMonths: lifeMonths }),
      ...(takesRate(method) ? { decliningRateBp: rateBp } : {}),
      ...(takesUnits(method) ? { totalEstimatedUnits: totalUnits } : {}),
      ...(asksStart ? { depreciationStartDate: start } : {}),
      reason: reason.trim(),
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) {
      setError(res.body);
      if (res.body.error === 'life_start_required') setStart((s) => s ?? '');
      return;
    }
    await onDone();
  };

  const startRefusal = startRefusalKey(error);
  const tooEarly = error?.error === 'period_already_processed' ? (error as { lastDepreciationPeriod?: unknown; earliest?: unknown }) : null;
  const openMonths = error?.error === 'earlier_months_open' ? String((error as { from?: unknown }).from ?? '') : null;
  const refusal = tooEarly === null ? correctionRefusalKey(error) : undefined;

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={t('assets.correction.methodTitle')}
      closeLabel={t('assets.common.close')}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t('assets.register.cancel')}
          </button>
          <button type="button" className="btn btn--secondary" disabled={!canPost || !valid || busy} onClick={() => void submit()}>
            {t('assets.correction.methodSave')}
          </button>
        </>
      }
    >
      <p className="fa-hint">
        {t('assets.register.form.numberLabel')}: <strong>{asset.number}</strong> · {asset.name}
      </p>
      {error !== null && tooEarly === null && openMonths === null && startRefusal === undefined && <ErrorBanner error={error} {...(refusal === undefined ? {} : { message: t(refusal) })} />}
      <Field
        label={t('assets.correction.period')}
        id="fa-mc-period"
        size="date"
        error={
          openMonths !== null
            ? t('assets.correction.refusal.earlier_months_open', { from: openMonths })
            : tooEarly === null
            ? undefined
            : t('assets.correction.periodTooEarly', { last: String(tooEarly.lastDepreciationPeriod ?? ''), earliest: String(tooEarly.earliest ?? '') })
        }
      >
        <MonthField id="fa-mc-period" value={period} onChange={(v) => setPeriod(v)} />
      </Field>
      <Field label={t('assets.correction.method')} id="fa-mc-method">
        <Select
          id="fa-mc-method"
          value={method}
          onChange={setMethod}
          options={withStored(METHODS.map((m) => ({ value: m, label: t(`assets.method.${m}`) })), [asset.depreciationMethod], (m) => t(`assets.method.${m}`))}
          ariaLabel={t('assets.correction.method')}
        />
      </Field>
      {method !== 'none' && (
        <Field label={t('assets.correction.usefulLife')} id="fa-mc-life" size="short">
          <input className="field" id="fa-mc-life" type="number" min={1} step={1} value={life} onChange={(e) => setLife(e.target.value)} />
        </Field>
      )}
      {takesRate(method) && (
        <Field label={t('assets.correction.decliningRate')} id="fa-mc-rate" size="short">
          <input className="field" id="fa-mc-rate" type="number" min={0} step="0.01" value={ratePct} onChange={(e) => setRatePct(e.target.value)} />
        </Field>
      )}
      {takesUnits(method) && (
        <Field label={t('assets.correction.totalUnits')} id="fa-mc-units" size="amount">
          <input className="field" id="fa-mc-units" type="number" min={1} step={1} value={units} onChange={(e) => setUnits(e.target.value)} />
        </Field>
      )}
      {asksStart && (
        <Field label={t('assets.form.field.depreciationStart')} id="fa-mc-start" size="date" error={startRefusal === undefined ? undefined : t(startRefusal)}>
          <DateField draft id="fa-mc-start" value={start || null} onChange={(v) => setStart(v ?? '')} />
        </Field>
      )}
      <Field label={t('assets.correction.reason')} id="fa-mc-reason" size="full" info={t('assets.correction.methodReasonInfo')}>
        <input className="field" id="fa-mc-reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
      </Field>
    </DetailDrawer>
  );
}

/** D241 an-stamm-split: the split refusals that have their own sentence; anything else is the shared banner text. */
export function splitRefusalKey(error: Err | null): string | undefined {
  if (error === null) return undefined;
  const code = String(error.error ?? '');
  const field = String((error as { field?: unknown }).field ?? '');
  if (code === 'invalid_input' && (field === 'costRappen' || field === 'date')) return `assets.split.refusal.${field}`;
  if (code === 'setting_off' || code === 'invalid_transition' || code === 'period_locked') return `assets.split.refusal.${code}`;
  return undefined;
}

/** One part of a split as `asset_get` answers it after the split. */
export interface SplitPart {
  id: string;
  number: string;
  name: string;
  costRappen: number;
  accumulatedRappen: number;
  netBookValueRappen: number;
}

export function parseSplitPart(body: unknown): SplitPart | null {
  const a = (body as { asset?: unknown })?.asset;
  if (a === null || typeof a !== 'object') return null;
  const r = a as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.number !== 'string') return null;
  const n = (v: unknown): number => (typeof v === 'number' ? v : 0);
  return {
    id: r.id,
    number: r.number,
    name: String(r.name ?? ''),
    costRappen: n(r.acquisitionCostRappen),
    accumulatedRappen: n(r.accumulatedDeprRappen),
    netBookValueRappen: n(r.netBookValueRappen),
  };
}

/**
 * an-stamm-split: an asset in use becomes two. The person names the cost the new part takes; the engine divides
 * the accumulated depreciation and the residual pro rata and answers with both parts, whose figures this drawer
 * then reads back (it never computes them). The undo is Stornieren on the split row in the Transaktionen.
 */
export function SplitDrawer({ asset, workspaceId, canPost, onClose, onDone }: DrawerProps) {
  const t = useT();
  const client = useClient();
  const askReason = useAskReason();
  const [date, setDate] = useState(() => bookToday());
  const [costMajor, setCostMajor] = useState('');
  const [name, setName] = useState(() => t('assets.split.partName', { name: asset.name }));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [parts, setParts] = useState<SplitPart[] | null>(null);
  // One key per act (D153): minted when the person commits, reused only to retry that same act.
  const [key, setKey] = useState<string | null>(null);

  const cost = Math.round(Number(costMajor.trim() || '0') * 100);
  const tooHigh = cost >= asset.acquisitionCostRappen;
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(cost) && cost > 0 && !tooHigh;

  const submit = async () => {
    setBusy(true);
    setError(null);
    const idempotencyKey = key ?? newKey();
    setKey(idempotencyKey);
    const why = optionalReason(reason);
    const res = await client.call('asset_split', {
      workspaceId,
      assetId: asset.id,
      date,
      costRappen: cost,
      ...(name.trim() === '' ? {} : { name: name.trim() }),
      ...(why === undefined ? {} : { reason: why }),
      idempotencyKey,
    });
    if (isErr(res.body)) {
      setBusy(false);
      setError(res.body);
      return;
    }
    const createdId = String((res.body as { created?: { assetId?: unknown } }).created?.assetId ?? '');
    const read = await Promise.all([asset.id, createdId].map((id) => client.call('asset_get', { workspaceId, assetId: id })));
    setParts(read.map((r) => (isErr(r.body) ? null : parseSplitPart(r.body))).filter((p): p is SplitPart => p !== null));
    setBusy(false);
    await onDone();
  };

  const refusal = splitRefusalKey(error);
  const fieldRefusal = refusal === 'assets.split.refusal.costRappen' || refusal === 'assets.split.refusal.date' ? refusal : undefined;
  const max = money(asset.acquisitionCostRappen);

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={t('assets.split.title')}
      closeLabel={t('assets.common.close')}
      {...(parts === null
        ? {
            footer: (
              <button
                type="button"
                className="btn btn--accent"
                data-money-commit="asset_split"
                disabled={!canPost || !valid || busy}
                onClick={() => void submit()}
              >
                {t('assets.split.post')}
              </button>
            ),
          }
        : {})}
    >
      <p className="fa-hint">
        {t('assets.register.form.numberLabel')}: <strong>{asset.number}</strong> · {asset.name} · {max}
      </p>
      {parts !== null ? (
        <section className="fa-split-result" aria-label={t('assets.split.result')}>
          <h4 className="fa-drawer-subtitle">{t('assets.split.result')}</h4>
          <table className="fa-split-parts">
            <thead>
              <tr>
                <th scope="col">{t('assets.register.col.number')}</th>
                <th scope="col" className="fa-num">{t('assets.register.col.cost')}</th>
                <th scope="col" className="fa-num">{t('assets.detail.accumulated')}</th>
                <th scope="col" className="fa-num">{t('assets.register.col.nbv')}</th>
              </tr>
            </thead>
            <tbody>
              {parts.map((p) => (
                <tr key={p.id} data-asset={p.id}>
                  <th scope="row">
                    <span className="fa-code">{p.number}</span> {p.name}
                  </th>
                  <td className="fa-num t-money">{money(p.costRappen)}</td>
                  <td className="fa-num t-money">{money(p.accumulatedRappen)}</td>
                  <td className="fa-num t-money">{money(p.netBookValueRappen)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : (
        <>
          {error !== null && fieldRefusal === undefined && <ErrorBanner error={error} {...(refusal === undefined ? {} : { message: t(refusal) })} />}
          <Field label={t('assets.split.date')} id="fa-split-date" size="date" error={fieldRefusal === 'assets.split.refusal.date' ? t(fieldRefusal) : undefined}>
            <DateField draft id="fa-split-date" value={date || null} onChange={(v) => setDate(v ?? '')} />
          </Field>
          <Field
            label={t('assets.split.cost')}
            id="fa-split-cost"
            size="amount"
            info={t('assets.split.costInfo')}
            error={tooHigh || fieldRefusal === 'assets.split.refusal.costRappen' ? t('assets.split.refusal.costRappen', { max }) : undefined}
          >
            <input className="field" id="fa-split-cost" type="number" min={0} step="0.01" value={costMajor} onChange={(e) => setCostMajor(e.target.value)} />
          </Field>
          <Field label={t('assets.split.name')} id="fa-split-name">
            <input className="field" id="fa-split-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
          </Field>
          {askReason && (
            <Field label={t('assets.split.reason')} id="fa-split-reason" size="full">
              <input className="field" id="fa-split-reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
            </Field>
          )}
          <ConsequenceLine verb="asset_split" />
        </>
      )}
    </DetailDrawer>
  );
}

export interface AccountRef {
  id: string;
  number: string;
  name: string;
}

type ExtraKind = 'extra' | 'impairment' | 'replacement';

/** One disposed asset of the workspace an Ersatzbeschaffung may take the reserves of. */
export interface DisposedAsset {
  id: string;
  number: string;
  name: string;
}

/** an-ch-ersatz: the disposed assets `asset_list` answers for status disposed, never the asset itself. */
export function disposedAssetsOf(body: unknown, selfId: string): DisposedAsset[] {
  const rows = (body as { assets?: unknown })?.assets;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.id === 'string')
    .filter((r) => r.status === 'disposed' && r.id !== selfId)
    .map((r) => ({ id: String(r.id), number: String(r.number ?? ''), name: String(r.name ?? '') }));
}

/**
 * an-ch-extra: a Zusatzabschreibung or a Wertberichtigung, never below the residual, with the required reason.
 * an-ch-ersatz: an Ersatzbeschaffung moves the hidden reserves a disposed asset realised onto this one (DBG 64);
 * the kind shows only while the workspace has a disposed asset to name.
 */
export function ExtraDepreciationDrawer({ asset, workspaceId, canPost, onClose, onDone, accounts }: DrawerProps & { accounts: readonly AccountRef[] }) {
  const t = useT();
  const client = useClient();
  const [kind, setKind] = useState<ExtraKind>('extra');
  const [date, setDate] = useState(() => bookToday());
  const [amountMajor, setAmountMajor] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [disposed, setDisposed] = useState<DisposedAsset[]>([]);
  const [soldId, setSoldId] = useState('');

  useEffect(() => {
    let live = true;
    void client.call('asset_list', { workspaceId, status: 'disposed' }).then((res) => {
      if (live) setDisposed(isErr(res.body) ? [] : disposedAssetsOf(res.body, asset.id));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, asset.id]);

  const amount = Math.round(Number(amountMajor.trim() || '0') * 100);
  const room = asset.netBookValueRappen - asset.residualValueRappen;
  const tooHigh = amount > room;
  const replacement = kind === 'replacement';
  const valid = date !== '' && Number.isFinite(amount) && amount > 0 && !tooHigh && reason.trim() !== '' && (!replacement || soldId !== '');
  const label = (id: string) => {
    const a = accounts.find((x) => x.id === id);
    return a === undefined ? '-' : `${a.number} ${a.name}`;
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    const res = await client.call('asset_extra_depreciation', {
      workspaceId,
      assetId: asset.id,
      date,
      amountRappen: amount,
      kind,
      ...(replacement ? { replacementOfAssetId: soldId } : {}),
      reason: reason.trim(),
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) {
      setError(res.body);
      return;
    }
    await onDone();
  };

  // an-ch-ersatz: the two refusals that belong to a field, each said there in words.
  const leftRappen = error?.error === 'exceeds_replacement_reserve' ? Number((error as { leftRappen?: unknown }).leftRappen ?? 0) : null;
  const badReference = error?.error === 'invalid_reference';
  const refusal = leftRappen === null && !badReference ? correctionRefusalKey(error) : undefined;
  const soldLabel = (() => {
    const d = disposed.find((x) => x.id === soldId);
    return d === undefined ? '' : `${d.number} ${d.name}`;
  })();
  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={t('assets.correction.extraTitle')}
      closeLabel={t('assets.common.close')}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t('assets.register.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--accent"
            data-money-commit="asset_extra_depreciation"
            disabled={!canPost || !valid || busy}
            onClick={() => void submit()}
          >
            {t('assets.correction.post')}
          </button>
        </>
      }
    >
      <p className="fa-hint">
        {t('assets.register.form.numberLabel')}: <strong>{asset.number}</strong> · {asset.name}
      </p>
      {error !== null && leftRappen === null && !badReference && (
        <ErrorBanner error={error} {...(refusal === undefined ? {} : { message: t(refusal, { max: money(room) }) })} />
      )}
      <div className="form-row">
        <span className="field-label-row">
          <span id="fa-xd-kind-label">{t('assets.correction.kind')}</span>
          <IconButton icon="info" small context={t('assets.correction.kindInfo')} />
        </span>
        <Segmented<ExtraKind>
          labelledBy="fa-xd-kind-label"
          value={kind}
          onChange={setKind}
          options={[
            { value: 'extra', label: t('assets.correction.kindExtra') },
            { value: 'impairment', label: t('assets.correction.kindImpairment') },
            ...(disposed.length > 0 ? [{ value: 'replacement' as const, label: t('assets.correction.kindReplacement') }] : []),
          ]}
        />
      </div>
      {replacement && (
        <Field
          label={t('assets.correction.replacementOf')}
          id="fa-xd-sold"
          error={badReference ? t('assets.correction.refusal.invalid_reference') : undefined}
        >
          <Select
            id="fa-xd-sold"
            value={soldId}
            onChange={(v) => {
              setSoldId(v);
              setError(null);
            }}
            options={[
              { value: '', label: t('assets.correction.chooseDisposed') },
              ...disposed.map((d) => ({ value: d.id, label: `${d.number} ${d.name}` })),
            ]}
            ariaLabel={t('assets.correction.replacementOf')}
          />
        </Field>
      )}
      <Field label={t('assets.correction.date')} id="fa-xd-date" size="date">
        <DateField draft id="fa-xd-date" value={date || null} onChange={(v) => setDate(v ?? '')} />
      </Field>
      <Field
        label={t('assets.correction.amount')}
        id="fa-xd-amount"
        size="amount"
        error={
          tooHigh
            ? t('assets.correction.refusal.below_residual', { max: money(room) })
            : leftRappen !== null
              ? t('assets.correction.refusal.exceeds_replacement_reserve', { left: money(leftRappen), asset: soldLabel })
              : undefined
        }
      >
        <input
          className="field"
          id="fa-xd-amount"
          type="number"
          min={0}
          step="0.01"
          value={amountMajor}
          onChange={(e) => {
            setAmountMajor(e.target.value);
            if (leftRappen !== null) setError(null);
          }}
        />
      </Field>
      <Field label={t('assets.correction.reason')} id="fa-xd-reason" size="full">
        <input className="field" id="fa-xd-reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <div className="fa-preview" aria-label={t('assets.acquisition.preview')}>
        <span className="fa-preview-title">{t('assets.acquisition.preview')}</span>
        <div className="fa-preview-line">
          <span>{t('assets.acquisition.debit')}</span>
          <span>{label(asset.glDeprExpenseAccountId)}</span>
          <span className="fa-num t-money">{money(amount > 0 ? amount : 0)}</span>
        </div>
        <div className="fa-preview-line">
          <span>{t('assets.acquisition.credit')}</span>
          <span>{label(asset.glAccumDeprAccountId)}</span>
          <span className="fa-num t-money">{money(amount > 0 ? amount : 0)}</span>
        </div>
      </div>
    </DetailDrawer>
  );
}
