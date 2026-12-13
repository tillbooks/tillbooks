/**
 * D243 R03, the Kasse tab TAGESUMSATZ, layout A (a list with a row detail, the Wiederkehrend / Aufträge pattern).
 *
 *  - The list: one row per booked day (`list_cash_takings`), gross and status; a row opens in place with its lines per
 *    VAT rate and its tenders. A reversed day reads «Storniert».
 *  - The day report (`cash_takings_day_report`) for the chosen day: by VAT rate and by tender.
 *  - The form (the add icon): one row per VAT rate (gross), one row per tender, the live net and tax from
 *    `preview_cash_takings` (the engine's one rounding rule) and the tender-sum check; «Buchen» posts the day with
 *    `post_cash_takings` under one idempotency key per opened form.
 *
 * Icons carry their words on hover (DESIGN.md rule 7); the shared `Select`, never a native `<select>`. The settings
 * (`cash.*`) live on the settings screen. Money is the engine's: the tab formats integer Rappen, it computes no VAT.
 * Wired into the Kasse shell by the coordinator (the R01 builder owns the route and the nav).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { useI18n, formatMoney, formatDate } from '../../../i18n';
import { useClient } from '../../../lib/client-context';
import { isErr } from '../../../lib/client';
import { useWorkspaceId } from '../../../app/workspace';
import { IconButton } from '../../../components/IconButton';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { EmptyState } from '../../../components/states/EmptyState';
import { Select } from '../../../components/Select';
import { DateField } from '../../../components/DateField';
import { TagGlyph, VOCABULARY, WarnTriangleGlyph } from '../../../components/icons';
import { Status } from '../../../components/Status';
import type { BarExtra } from '../Kassenbuch/BookBar';
import { KasseAmount } from '../Kassenbuch/KasseAmount';

const AddGlyph = VOCABULARY.add.glyph;
import { RATES, TENDERS, francsToMinor, payloadOf, tenderDifference, type RateRow, type TenderId, type TenderRow } from './model';
import './Tagesumsatz.css';
import '../phone.css';
import { bookToday } from '../../../lib/bookDay';

interface TakingsLine {
  taxCode: string | null;
  rateBp: number;
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
}
interface TakingsTender {
  tender: string;
  amountMinor: number;
  currency: string;
  foreignMinor: number | null;
  voucherNumber: string | null;
}
export interface TakingsDto {
  id: string;
  day: string;
  dayTo: string;
  entryId: string;
  entryStatus: 'posted' | 'reversed';
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
  text: string | null;
  lines: TakingsLine[];
  tenders: TakingsTender[];
}
interface PreviewDto {
  lines: TakingsLine[];
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
  warnings: string[];
}

const today = (): string => bookToday();
const newKey = (): string => `takings-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const rateLabel = (rateBp: number): string => `${(rateBp / 100).toString()} %`;

export interface TagesumsatzProps {
  currency?: string;
  /** The Kasse chosen on the page (one state for every tab): the list and the new day are that Kasse's. */
  registerId?: string;
  /** The month chosen on the page, as from / to (YYYY-MM-DD). */
  from?: string;
  to?: string;
  /**
   * The page's toolbar (layout A), given the tab's main act and its secondary act: «Tagesumsatz erfassen» sits at
   * the end of the Kasse's row, «Gutschein verkaufen» in the bar (on the phone in its «Weitere» menu).
   */
  bar?: (act: ReactNode, more: readonly BarExtra[]) => ReactNode;
}

export function Tagesumsatz({ currency = 'CHF', registerId, from, to, bar }: TagesumsatzProps) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [takings, setTakings] = useState<TakingsDto[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [voucherOpen, setVoucherOpen] = useState(false);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const res = await client.call('list_cash_takings', {
      workspaceId,
      ...(registerId !== undefined ? { registerId } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    });
    setTakings(isErr(res.body) ? [] : (((res.body as { takings?: TakingsDto[] }).takings ?? []) as TakingsDto[]));
  }, [client, workspaceId, registerId, from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  const tenderWord = (tender: string): string => t(`tagesumsatz.tender.${tender}`);
  const addAct = (
    // On the phone the act says «+ Tagesumsatz» (the pick), so the Kasse and its balance keep the row; its name stays whole.
    <button type="button" className="btn btn--secondary btn--sm kasse-bar__act" onClick={() => setFormOpen((v) => !v)} aria-expanded={formOpen} aria-label={t('tagesumsatz.add')} title={t('tagesumsatz.addContext')}>
      <AddGlyph size={16} aria-hidden="true" /> <span className="kasse-ph__wide">{t('tagesumsatz.add')}</span>
      <span className="kasse-ph__narrow">{t('tagesumsatz.addShort')}</span>
    </button>
  );
  const voucherAct = (
    <button type="button" className="btn btn--ghost btn--sm" onClick={() => setVoucherOpen((v) => !v)} aria-expanded={voucherOpen} title={t('tagesumsatz.voucher.context')}>
      <TagGlyph size={16} aria-hidden="true" /> {t('tagesumsatz.voucher.sell')}
    </button>
  );

  return (
    <section className="tagesumsatz kasse-ph" aria-label={t('tagesumsatz.title')}>
      {/* One «+ Tagesumsatz» (its day lives in its form) and the voucher sale as its own glyph and word. */}
      {bar !== undefined ? (
        bar(addAct, [{ key: 'voucher', label: t('tagesumsatz.voucher.sell'), glyph: <TagGlyph size={16} aria-hidden="true" />, onSelect: () => setVoucherOpen((v) => !v), node: voucherAct }])
      ) : (
        <div className="tagesumsatz__bar">
          {addAct}
          {voucherAct}
        </div>
      )}

      {formOpen ? (
        <TakingsForm
          currency={currency}
          {...(registerId !== undefined ? { registerId } : {})}
          onPosted={() => {
            setFormOpen(false);
            void load();
          }}
        />
      ) : null}

      {voucherOpen ? <VoucherForm {...(registerId !== undefined ? { registerId } : {})} onSold={() => setVoucherOpen(false)} /> : null}

      {takings !== null && takings.length === 0 && !formOpen ? (
        <EmptyState title={t('tagesumsatz.empty')} hint={t('tagesumsatz.emptyHint')} action={{ label: t('tagesumsatz.add'), onClick: () => setFormOpen(true) }} />
      ) : null}
      {takings !== null && takings.length > 0 ? (
        <DataTable<TakingsDto>
          columns={takingsColumns(takings, currency, t, tenderWord)}
          rows={takings}
          rowKey={(k) => k.id}
          caption={t('kasse.tab.tagesumsatz')}
          rowClassName={(k) => (k.entryStatus === 'reversed' ? 'tagesumsatz__row--reversed' : undefined)}
          expand={{ label: (k) => dayWord(k), openKey: openId, onOpenChange: setOpenId, render: (k) => <TakingsDetail k={k} currency={currency} tenderWord={tenderWord} /> }}
        />
      ) : null}
    </section>
  );
}

const dayWord = (k: TakingsDto): string => (k.day === k.dayTo ? formatDate(k.day) : `${formatDate(k.day)} – ${formatDate(k.dayTo)}`);

/**
 * Layout A's columns (UI pass 25.11.2026): Datum, one column per VAT rate the list holds, one per tender, the
 * Total and the state. Each cell is one figure the engine stored on the takings; nothing is added up here.
 */
function takingsColumns(takings: readonly TakingsDto[], currency: string, t: (k: string) => string, tenderWord: (x: string) => string): DataTableColumn<TakingsDto>[] {
  const rates = [...new Set(takings.flatMap((k) => k.lines.map((l) => l.rateBp)))].sort((a, b) => b - a);
  const tenders = TENDERS.filter((x) => takings.some((k) => k.tenders.some((y) => y.tender === x)));
  const dash = <span className="tagesumsatz__dim">–</span>;
  return [
    { key: 'day', header: t('tagesumsatz.col.day'), render: (k) => <span data-ph="a">{dayWord(k)}</span> },
    ...rates.map((bp) => ({
      key: `rate-${bp}`,
      header: rateLabel(bp),
      numeric: true,
      render: (k: TakingsDto) => {
        const l = k.lines.find((x) => x.rateBp === bp);
        return l === undefined ? dash : formatMoney(l.grossMinor, currency);
      },
    })),
    ...tenders.map((x) => ({
      key: `tender-${x}`,
      header: tenderWord(x),
      numeric: true,
      render: (k: TakingsDto) => {
        const y = k.tenders.find((z) => z.tender === x);
        return y === undefined ? dash : formatMoney(y.amountMinor, currency);
      },
    })),
    {
      key: 'total',
      header: t('tagesumsatz.col.gross'),
      numeric: true,
      render: (k) => (
        <b data-ph="b" className="tagesumsatz__total">
          {formatMoney(k.grossMinor, currency)}
        </b>
      ),
    },
    {
      key: 'status',
      header: t('tagesumsatz.col.status'),
      width: '1%',
      render: (k) => (
        <span data-ph="c">
          <Status kind={k.entryStatus === 'reversed' ? 'inactive' : 'success'} label={k.entryStatus === 'reversed' ? t('tagesumsatz.status.reversed') : t('tagesumsatz.status.posted')} />
        </span>
      ),
    },
  ];
}

/**
 * A takings opened below its row: only what the row does not show. One line per VAT rate with its net and MWST, a
 * foreign-currency tender's own amount, a voucher's number, and the journal entry. The tenders and the total stand
 * in the row already and are not repeated (Cognitive load rule 4).
 */
function TakingsDetail({ k, currency, tenderWord }: { k: TakingsDto; currency: string; tenderWord: (t: string) => string }) {
  const { t } = useI18n();
  const extras = k.tenders.filter((x) => x.foreignMinor !== null || x.voucherNumber !== null);
  return (
    <div className="tagesumsatz__detail">
      {k.lines.map((l, i) => (
        <p key={`l${i}`} className="tagesumsatz__line t-num">
          <span className="tagesumsatz__k">{rateLabel(l.rateBp)}</span>
          <span>
            {t('tagesumsatz.col.net')} {formatMoney(l.netMinor, currency)}
          </span>
          <span className="tagesumsatz__dim" aria-hidden="true">
            ·
          </span>
          <span>
            {t('tagesumsatz.col.tax')} {formatMoney(l.taxMinor, currency)}
          </span>
        </p>
      ))}
      {extras.map((x, i) => (
        <p key={`t${i}`} className="tagesumsatz__line">
          <span className="tagesumsatz__k">{tenderWord(x.tender)}</span>
          {x.foreignMinor !== null ? <span className="t-num">{formatMoney(x.foreignMinor, x.currency)}</span> : null}
          {x.voucherNumber !== null ? <span>{x.voucherNumber}</span> : null}
        </p>
      ))}
      {k.text !== null && k.text !== '' ? <p className="tagesumsatz__line">{k.text}</p> : null}
    </div>
  );
}

function TakingsForm({ currency, registerId, onPosted }: { currency: string; registerId?: string; onPosted: () => void }) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [day, setDay] = useState<string>(today());
  const [rates, setRates] = useState<RateRow[]>([{ rate: '8.1', gross: '' }]);
  const [tenders, setTenders] = useState<TenderRow[]>([{ tender: 'cash', amount: '' }]);
  const [preview, setPreview] = useState<PreviewDto | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key] = useState(newKey);
  const payload = useMemo(() => payloadOf(rates, tenders), [rates, tenders]);
  const diff = tenderDifference(rates, tenders);

  useEffect(() => {
    if (workspaceId === null || payload === null) {
      setPreview(null);
      return;
    }
    let live = true;
    void client.call('preview_cash_takings', { workspaceId, day, ...payload }).then((res) => {
      if (!live) return;
      if (isErr(res.body)) {
        setPreview(null);
        setRefusal(String((res.body as { error?: string }).error ?? 'error'));
      } else {
        setPreview(res.body as unknown as PreviewDto);
        setRefusal(null);
      }
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, day, payload]);

  const post = async () => {
    if (workspaceId === null || payload === null) return;
    setBusy(true);
    const res = await client.call('post_cash_takings', { workspaceId, day, ...(registerId !== undefined ? { registerId } : {}), ...payload, idempotencyKey: key });
    setBusy(false);
    if (isErr(res.body)) setRefusal(String((res.body as { error?: string }).error ?? 'error'));
    else onPosted();
  };

  const rateOptions = RATES.map((r) => ({ value: r, label: `${r} %` }));
  const tenderOptions = TENDERS.map((x) => ({ value: x, label: t(`tagesumsatz.tender.${x}`) }));

  return (
    <form
      className="tagesumsatz__form"
      aria-label={t('tagesumsatz.add')}
      onSubmit={(e) => {
        e.preventDefault();
        void post();
      }}
    >
      <div className="tagesumsatz__field">
        <span aria-hidden="true">{t('tagesumsatz.col.day')}</span>
        <DateField value={day} onChange={(v) => setDay(v ?? today())} ariaLabel={t('tagesumsatz.col.day')} />
      </div>

      <fieldset className="tagesumsatz__rows">
        <legend>{t('tagesumsatz.rates')}</legend>
        {rates.map((r, i) => (
          <div className="tagesumsatz__line" key={`r${i}`}>
            <Select ariaLabel={t('tagesumsatz.col.rate')} value={r.rate} options={rateOptions} onChange={(v) => setRates(rates.map((x, j) => (j === i ? { ...x, rate: v } : x)))} />
            <input
              className="field t-num"
              inputMode="decimal"
              aria-label={t('tagesumsatz.grossFor', { rate: `${r.rate} %` })}
              value={r.gross}
              onChange={(e) => setRates(rates.map((x, j) => (j === i ? { ...x, gross: e.target.value } : x)))}
            />
            <span className="tagesumsatz__computed num" data-testid={`net-${i}`}>
              {preview?.lines[i] !== undefined ? `${formatMoney(preview.lines[i].netMinor, currency)} + ${formatMoney(preview.lines[i].taxMinor, currency)}` : ''}
            </span>
            {rates.length > 1 ? <IconButton icon="remove" small context={`${r.rate} %`} onClick={() => setRates(rates.filter((_, j) => j !== i))} /> : null}
          </div>
        ))}
        <IconButton icon="add" small name={t('tagesumsatz.addRate')} context={t('tagesumsatz.rates')} onClick={() => setRates([...rates, { rate: RATES[rates.length % RATES.length] ?? '8.1', gross: '' }])} />
      </fieldset>

      <fieldset className="tagesumsatz__rows">
        <legend>{t('tagesumsatz.tenders')}</legend>
        {tenders.map((x, i) => (
          <div className="tagesumsatz__line" key={`t${i}`}>
            <Select ariaLabel={t('tagesumsatz.col.tenders')} value={x.tender} options={tenderOptions} onChange={(v) => setTenders(tenders.map((y, j) => (j === i ? { ...y, tender: v as TenderId } : y)))} />
            <input
              className="field t-num"
              inputMode="decimal"
              aria-label={t('tagesumsatz.amountFor', { tender: t(`tagesumsatz.tender.${x.tender}`) })}
              value={x.amount}
              onChange={(e) => setTenders(tenders.map((y, j) => (j === i ? { ...y, amount: e.target.value } : y)))}
            />
            {tenders.length > 1 ? <IconButton icon="remove" small context={t(`tagesumsatz.tender.${x.tender}`)} onClick={() => setTenders(tenders.filter((_, j) => j !== i))} /> : null}
          </div>
        ))}
        <IconButton icon="add" small name={t('tagesumsatz.addTender')} context={t('tagesumsatz.tenders')} onClick={() => setTenders([...tenders, { tender: TENDERS[tenders.length % TENDERS.length] ?? 'card', amount: '' }])} />
      </fieldset>

      <div className="tagesumsatz__totals" aria-live="polite">
        {preview !== null ? (
          <span data-testid="totals">
            {t('tagesumsatz.col.net')} <b className="num">{formatMoney(preview.netMinor, currency)}</b> · {t('tagesumsatz.col.tax')}{' '}
            <b className="num">{formatMoney(preview.taxMinor, currency)}</b> · {t('tagesumsatz.col.gross')} <b className="num">{formatMoney(preview.grossMinor, currency)}</b>
          </span>
        ) : null}
        {diff !== 0 ? (
          <span className="tagesumsatz__diff" role="status" title={t('tagesumsatz.diffHint')} data-testid="diff">
            <WarnTriangleGlyph size={16} aria-hidden="true" /> <KasseAmount minor={diff} currency={currency} plus />
          </span>
        ) : null}
        {refusal !== null && diff === 0 ? (
          <span className="tagesumsatz__refusal" role="alert">
            {t(`tagesumsatz.refusal.${refusal}`) === `tagesumsatz.refusal.${refusal}` ? refusal : t(`tagesumsatz.refusal.${refusal}`)}
          </span>
        ) : null}
      </div>
      <button type="submit" className="btn btn--primary" disabled={busy || payload === null || diff !== 0 || preview === null}>
        {t('tagesumsatz.post')}
      </button>
    </form>
  );
}

/** R05: sell a Gutschein (`sell_voucher`); kind value or service, paid in cash, by card or TWINT. */
function VoucherForm({ onSold, registerId }: { onSold: () => void; registerId?: string }) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [day, setDay] = useState<string>(today());
  const [number, setNumber] = useState('');
  const [amount, setAmount] = useState('');
  const [kind, setKind] = useState<'value' | 'service'>('value');
  const [tender, setTender] = useState<'cash' | 'card' | 'twint'>('cash');
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key] = useState(newKey);
  const minor = francsToMinor(amount);
  const ready = number.trim() !== '' && minor !== null && minor > 0;

  const sell = async () => {
    if (workspaceId === null || !ready) return;
    setBusy(true);
    const res = await client.call('sell_voucher', { workspaceId, day, ...(registerId !== undefined ? { registerId } : {}), number: number.trim(), amountMinor: minor, kind, tender, idempotencyKey: key });
    setBusy(false);
    if (isErr(res.body)) setRefusal(String((res.body as { error?: string }).error ?? 'error'));
    else onSold();
  };

  return (
    <form
      className="tagesumsatz__form"
      aria-label={t('tagesumsatz.voucher.sell')}
      onSubmit={(e) => {
        e.preventDefault();
        void sell();
      }}
    >
      <div className="tagesumsatz__line">
        <DateField value={day} onChange={(v) => setDay(v ?? today())} ariaLabel={t('tagesumsatz.col.day')} />
        <input className="field" aria-label={t('tagesumsatz.voucher.number')} value={number} onChange={(e) => setNumber(e.target.value)} />
        <input className="field t-num" inputMode="decimal" aria-label={t('tagesumsatz.voucher.amount')} value={amount} onChange={(e) => setAmount(e.target.value)} />
        <Select
          ariaLabel={t('tagesumsatz.voucher.kind')}
          value={kind}
          options={[
            { value: 'value', label: t('tagesumsatz.voucher.value') },
            { value: 'service', label: t('tagesumsatz.voucher.service') },
          ]}
          onChange={(v) => setKind(v === 'service' ? 'service' : 'value')}
        />
        <Select
          ariaLabel={t('tagesumsatz.col.tenders')}
          value={tender}
          options={(['cash', 'card', 'twint'] as const).map((x) => ({ value: x, label: t(`tagesumsatz.tender.${x}`) }))}
          onChange={(v) => setTender(v === 'card' || v === 'twint' ? v : 'cash')}
        />
      </div>
      {refusal !== null ? (
        <span className="tagesumsatz__refusal" role="alert">
          {t(`tagesumsatz.refusal.${refusal}`) === `tagesumsatz.refusal.${refusal}` ? refusal : t(`tagesumsatz.refusal.${refusal}`)}
        </span>
      ) : null}
      <button type="submit" className="btn btn--primary" disabled={busy || !ready}>
        {t('tagesumsatz.voucher.sellButton')}
      </button>
    </form>
  );
}

export default Tagesumsatz;
