/**
 * The step «Fremdwährungen» (G22 §11, A22): the closing rate of every currency with an open position, what each
 * position is worth at it, and the one posting. Three kinds of figures, three places (DESIGN.md): the recorded rate is
 * text with its day and source, a rate a person sets is a field, and what TILL works out stands in its own table that
 * says from what. It follows the field as it is typed, with the engine's own conversion (`convertMinor`, integer
 * Rappen), and before anything posts the figures are read once more: a figure nobody saw is never booked.
 *
 * A typed rate stores itself when its field is left (D315), for the period end and under the person, and the card's head
 * offers the way back; typed again it is corrected, emptied it is taken away, both only while nothing used it (the
 * engine's word). «Buchen» only posts. A fetched rate for that very day is text, and so is every rate once it is booked.
 */
import { useCallback, useId, useRef, useState } from 'react';

import { convertMinor, parseRate } from '../../../../src/core/fx/rateMath.js';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { Tooltip } from '../../components/Tooltip';
import { VOCABULARY } from '../../components/icons/vocabulary';
import { ErrorBanner, Skeleton } from '../../components/states';
import { formatDate, formatMoney, useT } from '../../i18n';
import { useConsequence } from '../../lib/approval-tiers';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { FX_REVALUATION_MODES } from '../Accounts/model';
import { farRateOf, parseRates, parseRevaluation, refusalOf, type FxBeside, type FxRevaluationView, type RateRow } from '../Fx/model';
import type { StepProps } from './acts';
import { RateImport } from './RateImport';
import { lastDayBefore, rec } from './model';
import { LockGlyph } from '../../components/states/glyphs';
import { ActButton, dayMonth, Difference, OpenLink, WithReason, pressable, type Off } from './parts';
import { Records, type RecordColumn } from './Records';
import { isRefusal, NotNeeded, useRead } from './Steps';
import { useFolded } from './usePhone';
import { useWriteKeys } from './writeKeys';

const InfoGlyph = VOCABULARY.info.glyph;
const BROKEN: Err = { ok: false, error: 'unexpected_error' } as Err;

interface CurrencyRow {
  currency: string;
  /** The rate the engine values with today, null while none is admissible. */
  used: { rate: string; asOf: string | null; source: string | null } | null;
  /** The newest rate recorded up to the period end, shown when none is admissible. */
  last: { rate: string; asOf: string; source: string } | null;
  /** The rate a person typed for the period end: the one the field holds. */
  own: { id: string; rate: string } | null;
}

function currenciesOf(view: FxRevaluationView, rates: readonly RateRow[]): CurrencyRow[] {
  const names = [...new Set([...view.unvalued.map((p) => p.currency), ...view.needsRate.map((n) => n.currency), ...view.positions.filter((p) => p.rate !== null).map((p) => p.currency)])].sort();
  return names.map((currency) => {
    const p = view.positions.find((x): x is typeof x & { rate: string } => x.currency === currency && x.rate !== null);
    const newest = rates.filter((r) => r.baseCurrency === currency && r.asOf <= view.periodEnd).sort((a, b) => (a.asOf < b.asOf ? 1 : -1))[0];
    const own = rates.find((r) => r.baseCurrency === currency && r.asOf === view.periodEnd && r.source === 'manual');
    return { currency, own: own === undefined ? null : { id: own.id, rate: own.rate }, used: p === undefined ? null : { rate: p.rate, asOf: p.rateAsOf, source: rates.find((r) => r.baseCurrency === currency && r.asOf === p.rateAsOf && r.rate === p.rate)?.source ?? null }, last: newest === undefined ? null : { rate: newest.rate, asOf: newest.asOf, source: newest.source } };
  });
}

/** The second half of a double click was aimed at the figures before the first one: it books nothing. */
const single = <P extends { onClick: () => void }>(props: P) => ({ ...props, onClick: (e: { detail: number }) => (e.detail < 2 ? props.onClick() : undefined) });

export function FxStep({ workspaceId, view, step, locked, here, acts }: StepProps) {
  const t = useT();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const canCancel = useCan(CAP.cancelBookings);
  const canDecide = useCan(CAP.manageChart);
  const tip = useConsequence('post_fx_revaluation');
  const fieldId = useId();
  const narrow = useFolded();
  const periodEnd = view.periodEnd;
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<Err | null>(null);
  const [asking, setAsking] = useState(false);
  const storing = useRef<Promise<boolean>>(Promise.resolve(true));
  /** The person's own rates as last read or stored, ahead of the next render. */
  const stored = useRef<Record<string, CurrencyRow['own']>>({});
  const readOf = useRef<unknown>(null);
  const undo = useRef<(() => Promise<void>) | null>(null);
  /** What a rate this step stored was far from, by currency: said again with the booking. */
  const farStored = useRef<Record<string, string | null>>({});

  const read = useCallback(async () => {
    const [reval, rates] = await Promise.all([client.call('fx_revaluation', { workspaceId, periodEnd }), client.call('list_exchange_rates', { workspaceId })]);
    if (isErr(reval.body)) return reval.body;
    const parsed = parseRevaluation(reval.body);
    return parsed === null ? BROKEN : { reval: parsed, rates: isErr(rates.body) ? [] : (parseRates(rates.body) ?? []) };
  }, [client, workspaceId, periodEnd]);
  const { state, reload } = useRead(read, isRefusal);

  // The year's step says «vollständig» where the month's says «gebucht», so the posting itself is asked: is there one.
  const booking = view.checklist.items.find((i) => i.verb === 'post_fx_revaluation')?.probeResult ?? null;
  const posted = step.code === 'booked' || booking?.found === true;
  const reversed = step.code === 'reversed';
  const runId = booking?.detail.runId;
  const once = booking?.detail.again === false;
  const reversalDate = booking?.reversalDate ?? null;
  const keys = useWriteKeys(`${periodEnd}:${typeof runId === 'string' ? runId : ''}:${posted ? 'posted' : reversed ? 'reversed' : 'open'}`);
  const right: Off | null = canPost ? null : { reason: t('checklists.needsPost'), lock: true };

  // A period that still runs has no closing rate yet, and its one posting would be spent on a guess.
  const running = view.phase === 'running';

  if (state.status === 'loading') return <Skeleton rows={3} height={18} />;
  if (state.status === 'error') return <ErrorBanner error={state.error} onRetry={() => void reload()} />;
  const { reval, rates } = state.value;
  const list = currenciesOf(reval, rates);
  if (readOf.current !== state.value) {
    readOf.current = state.value;
    stored.current = Object.fromEntries(list.map((c) => [c.currency, c.own]));
  }
  // What the field says and the books do not yet: a field nobody touched, or one that says what is stored, is no change.
  const own = (currency: string): string => {
    const text = typed[currency]?.trim() ?? '';
    const mine = list.find((c) => c.currency === currency)?.own?.rate;
    return mine !== undefined && parseRate(text) === parseRate(mine) ? '' : text;
  };
  const textOf = (c: CurrencyRow): string => own(c.currency) || (c.used?.rate ?? '');
  const rateOf = (currency: string): bigint | null => {
    const c = list.find((x) => x.currency === currency);
    return c === undefined ? null : parseRate(textOf(c));
  };
  const nameOf = (p: { accountNumber: string; kind: string; currency?: string }): string => `${p.accountNumber} ${t(`fx.kind.${p.kind}`)} ${p.currency ?? ''}`.trim();
  const rows = [...reval.positions.map((p) => ({ ...p, rate: p.rate as string | null, revalued: p.revaluedChfMinor as number | null })), ...reval.unvalued.map((p) => ({ ...p, rate: null, revalued: null })), ...reval.residuals.map((p) => ({ ...p, fcAmountMinor: 0, rate: null, revalued: 0 as number | null }))].map((p) => {
    // No euros are worth no francs, whatever rate a field says.
    const text = p.fcAmountMinor === 0 ? '' : own(p.currency);
    const engine = text === '' || text === p.rate ? p.revalued : null;
    const scaled = rateOf(p.currency);
    const worth = engine ?? (scaled === null ? null : convertMinor(p.fcAmountMinor, scaled));
    return { ...p, id: `${p.accountNumber}-${p.currency}`, name: nameOf(p), worth, by: scaled === null || p.fcAmountMinor === 0 ? null : textOf(list.find((c) => c.currency === p.currency) as CurrencyRow) };
  });
  const missing = list.filter((c) => rateOf(c.currency) === null);
  // A gain the company leaves out is in no entry, so not in the total either. Francs without a currency (no amount) always go.
  const booked = (fcAmountMinor: number, difference: number): number => (reval.leavesGainsOut && fcAmountMinor !== 0 && difference > 0 ? 0 : difference);
  const total = rows.every((r) => r.worth !== null) ? rows.reduce((s, r) => s + booked(r.fcAmountMinor, (r.worth as number) - r.bookChfMinor), 0) : null;
  const off: Off | null =
    right ?? (running ? { reason: t('closing.head.from', { date: formatDate(lastDayBefore(periodEnd, -1)) }) } : locked !== null ? { reason: locked, lock: true } : missing.length > 0 ? { reason: missing.length === 1 ? t('closing.fx.enterOne', { currency: missing[0]?.currency ?? '' }) : t('closing.fx.enterAll', { currencies: missing.map((m) => m.currency).join(', ') }) } : null);

  /** One change of a rate: the engine's answer, or its refusal. */
  const write = async (verb: 'record_exchange_rate' | 'exchange_rate_correct', input: Record<string, unknown>): Promise<Record<string, unknown> | Err> => {
    const { body } = await client.call(verb, { workspaceId, ...input, idempotencyKey: keys.keyFor([verb, input]) });
    keys.settle([verb, input], body);
    return isErr(body) ? body : (body as Record<string, unknown>);
  };

  /** Stores what the field of one currency says, if that is a change. False: refused, and the reason stands below. */
  const store = async (currency: string, text: string): Promise<boolean> => {
    const own = stored.current[currency] ?? null;
    const before = own?.rate ?? null;
    if (text === '' ? own === null : own !== null && parseRate(text) === parseRate(own.rate)) return true;
    if (text !== '' && parseRate(text) === null) return false;
    const record = (rate: string) => write('record_exchange_rate', { baseCurrency: currency, rate, asOf: periodEnd, source: 'manual' });
    const answer = own === null ? await record(text) : await write('exchange_rate_correct', { rateId: own.id, rate: text === '' ? null : text });
    if (isRefusal(answer)) {
      setRefused(answer);
      // A rate somebody used stays: the field shows it again. Any other text is still the person's to correct.
      if (answer.error === 'rate_in_use') setTyped((m) => ({ ...m, [currency]: before ?? '' }));
      // An answer that never came may still have been written: what stands recorded now is read again.
      await reload();
      return false;
    }
    const id = String(answer.rateId);
    const far = farRateOf(answer);
    const farWords = far === null ? null : t('fx.farFromLast', { currency, rate: far.rate, last: far.lastRate, date: formatDate(far.lastAsOf) });
    farStored.current = { ...farStored.current, [currency]: farWords };
    const undone = async (): Promise<void> => {
      farStored.current = { ...farStored.current, [currency]: null };
      const back = text === '' ? await record(before as string) : await write('exchange_rate_correct', { rateId: id, rate: before });
      // What was typed into the field meanwhile is not this change, and stays.
      setTyped((m) => ((m[currency]?.trim() ?? text) === text ? (({ [currency]: _gone, ...rest }) => rest)(m) : m));
      await reload();
      acts.changed(isRefusal(back) ? (words(back) ?? t('closing.fx.rateStays')) : undefined);
    };
    undo.current = undone;
    stored.current[currency] = text === '' ? null : { id, rate: text };
    await reload();
    // One change back: a rate typed and stored while the button was pressed is the last change then, and only that one goes.
    acts.changed(text === '' ? t('closing.fx.rateRemoved', { currency }) : (farWords ?? t('closing.fx.rateStored', { currency, rate: text })), async () => {
      storing.current = storing.current.then(async () => {
        await undo.current?.();
        undo.current = null;
        return true;
      });
      await storing.current;
    });
    return true;
  };

  /** One field after the other, and a booking after all of them: the click that leaves a field finds its rate stored. */
  const queue = (currency: string): Promise<boolean> => {
    const text = typed[currency];
    if (text === undefined) return storing.current.then(() => true);
    storing.current = storing.current.then(() => store(currency, text.trim()));
    return storing.current;
  };

  const post = async () => {
    const seen = rows.map((r) => `${r.id}:${r.fcAmountMinor}:${r.bookChfMinor}:${String(r.worth)}`).sort();
    setBusy(true);
    setRefused(null);
    for (const c of list) if (!(await queue(c.currency))) return setBusy(false);
    const now = (await client.call('fx_revaluation', { workspaceId, periodEnd })).body;
    const fresh = isErr(now) ? null : parseRevaluation(now);
    const same = fresh !== null && fresh.leavesGainsOut === reval.leavesGainsOut && fresh.unvalued.length === 0 && JSON.stringify([...fresh.positions.map((p) => `${p.accountNumber}-${p.currency}:${p.fcAmountMinor}:${p.bookChfMinor}:${p.revaluedChfMinor}`), ...fresh.residuals.map((p) => `${p.accountNumber}-${p.currency}:0:${p.bookChfMinor}:0`)].sort()) === JSON.stringify(seen);
    if (!same) {
      setBusy(false);
      setRefused(isErr(now) ? now : ({ ok: false, error: 'figures_changed' } as Err));
      setTyped({});
      return void reload();
    }
    // The figures belong to the key: the same click after a lost answer is the same posting, other figures are another.
    const { body } = await client.call('post_fx_revaluation', { workspaceId, periodEnd, seen: fresh.fingerprint, idempotencyKey: keys.keyFor(['post', periodEnd, seen]) });
    keys.settle(['post', periodEnd, seen], body);
    setBusy(false);
    if (isErr(body)) setRefused(body);
    else setTyped({});
    await reload();
    const back = rec(body)?.reversalDate;
    // The click that stores a rate and books at it has one line to speak in: a far rate is said beside the posting, not lost under it.
    const booked = typeof back === 'string' ? t('closing.fx.posted', { date: formatDate(back) }) : t(rec(body)?.posted === true ? 'closing.fx.postedForGood' : 'fx.postedNothing');
    acts.changed([...(isErr(body) ? [] : [booked]), ...Object.values(farStored.current).filter((w) => w !== null)].join(' ') || undefined);
  };

  /** A person's word on an account the books cannot prove: valued, or left alone. The way back is the setting before. */
  const decide = async (p: Pick<FxBeside, 'accountId' | 'accountNumber' | 'mode'>, mode: string) => {
    if (mode === p.mode) return;
    const set = async (fxRevaluation: string): Promise<Err | null> => {
      const { body } = await client.call('update_account', { workspaceId, accountId: p.accountId, fxRevaluation });
      return isErr(body) ? body : null;
    };
    setBusy(true);
    setRefused(null);
    const failed = await set(mode);
    setBusy(false);
    if (failed !== null) setRefused(failed);
    await reload();
    if (failed !== null) return;
    acts.changed(t('closing.fx.decided', { account: p.accountNumber, mode: t(`account.fxRevaluation.${mode}`) }), async () => {
      const back = await set(p.mode);
      if (back !== null) setRefused(back);
      await reload();
      acts.changed();
    });
  };

  const reverse = async () => {
    setAsking(false);
    setBusy(true);
    setRefused(null);
    const { body } = await client.call('fx_revaluation_reverse', { workspaceId, runId, idempotencyKey: keys.keyFor(['reverse', runId]) });
    keys.settle(['reverse', runId], body);
    setBusy(false);
    if (isErr(body)) setRefused(body);
    await reload();
    acts.changed(isErr(body) ? undefined : t('closing.fx.reversed'));
  };

  const words = (e: Err): string | null => {
    const known = refusalOf(e);
    if (e.error === 'rate_conflict') return t('closing.fx.rateConflict');
    if (e.error === 'rate_in_use') return t(e.usedBy === 'agent_action' ? 'closing.fx.rateProposed' : 'closing.fx.rateInUse');
    if (e.error === 'transport_error' || e.error === 'unexpected_error') return t('closing.fx.noAnswer');
    if (e.error === 'figures_changed') return t('closing.fx.figuresChanged');
    if (known === null) return null;
    if (known.code === 'period_locked') return t('fx.periodLockedBody');
    if (known.code === 'already_posted') return t('fx.alreadyPosted');
    if (known.code === 'needs_account') return t('fx.needsAccountBody', { number: known.number ?? '' });
    return t('fx.needsRate');
  };

  const recorded = (c: CurrencyRow): string => {
    const r = c.used?.asOf != null ? { rate: c.used.rate, asOf: c.used.asOf, source: c.used.source } : c.used === null ? c.last : null;
    if (r === null) return '';
    // A rate typed for the very day says it all by itself; where a rate comes from is said when it was fetched.
    if (r.source === 'manual' && c.used !== null && r.asOf === periodEnd) return '';
    const from = r.source === null || r.source === 'manual' ? formatDate(r.asOf) : `${formatDate(r.asOf)}, ${t(`fx.sourceKind.${r.source}`)}`;
    return c.used === null ? t('closing.fx.last', { rate: r.rate, date: from }) : from;
  };
  type Row = (typeof rows)[number];
  // Decided or put right after the booking: nothing of it is booked until the run is reversed and booked again.
  const notInRun = (Array.isArray(booking?.detail.notInRun) ? booking.detail.notInRun : []).map((n) => `${String(rec(n)?.accountNumber)}-${String(rec(n)?.currency)}`);
  // Francs a valued account's own value leaves out belong to no currency: their row has none.
  type Left = Omit<FxBeside, 'reason'> & { reason: FxBeside['reason'] | 'not_in_run'; currency?: string; fcAmountMinor?: number };
  const leftAlone: Left[] = [
    ...reval.undecided,
    ...reval.besides,
    ...(posted ? rows.filter((r) => notInRun.includes(r.id)).map((r) => ({ ...r, mode: 'auto' as const, reason: 'not_in_run' as const, aboutMinor: r.worth === null ? null : r.worth - r.bookChfMinor })) : []),
  ];
  const whyOf = (p: Left): string => t(p.reason === 'not_in_run' && once ? 'closing.fx.reason.not_in_run_once' : `closing.fx.reason.${p.reason}`);
  // A phone has no room for the currency on every line: the line's name carries the foreign one (so it wraps and is never
  // cut), the head the books'.
  const amount = (minor: number, currency: string): string => (narrow ? formatMoney(minor, '').trim() : formatMoney(minor, currency));
  const inBase = (label: string): string => (narrow ? `${label} ${reval.baseCurrency}` : label);
  const account: RecordColumn<Row> = { key: 'account', label: t('fx.account'), kind: 'text', fill: true, value: (r) => r.name, render: (r) => <div className="clo-stack" data-position={r.id}>{r.name}</div> };
  const base = (minor: number | null) => (minor === null ? null : { minor, currency: reval.baseCurrency });

  return (
    <>
      {list.length > 0 && (
        <div className="clo-rates">
          {list.map((c) => {
            const fixed = locked !== null || posted || reversed || (c.used?.asOf === periodEnd && c.used.source !== 'manual');
            // The field holds the person's own rate; beside it stands what was fetched.
            const fetched = fixed || c.own === null;
            return (
              <div key={c.currency} className="clo-rate" data-currency={c.currency}>
                <span>{c.currency}</span>
                <span className="t-num">{fetched ? (c.used?.rate ?? '') : ''}</span>
                <span className="clo-dim">{recorded(c)}</span>
                {!fixed && (
                  <input
                    id={`${fieldId}-${c.currency}`}
                    className="field clo-rate__in"
                    inputMode="decimal"
                    autoComplete="off"
                    aria-label={t('closing.fx.per', { currency: c.currency, date: formatDate(periodEnd) })}
                    placeholder={t('closing.fx.rate', { date: dayMonth(periodEnd) })}
                    value={typed[c.currency] ?? c.own?.rate ?? ''}
                    disabled={busy || running || !canPost}
                    aria-invalid={own(c.currency) !== '' && parseRate(own(c.currency)) === null ? true : undefined}
                    onChange={(e) => {
                      setRefused(null);
                      setTyped((m) => ({ ...m, [c.currency]: e.target.value }));
                    }}
                    onBlur={() => void queue(c.currency)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void queue(c.currency);
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
      {!posted && !reversed && locked === null && list.some((c) => c.used?.asOf !== periodEnd) && <RateImport workspaceId={workspaceId} periodEnd={periodEnd} currencies={list.map((c) => c.currency)} off={right} onDone={(said) => void reload().then(() => acts.changed(said))} />}
      {rows.length > 0 && (
        <Records<Row>
          id="closing-fx-positions"
          caption={t('closing.fx.positions', { date: formatDate(periodEnd) })}
          rows={rows}
          rowKey={(r) => r.id}
          columns={[
            account,
            { key: 'fc', label: t('closing.fx.foreign'), kind: 'amount', numeric: true, spare: true, value: (r) => ({ minor: r.fcAmountMinor, currency: r.currency }), render: (r) => amount(r.fcAmountMinor, r.currency) },
            { key: 'book', label: inBase(t('closing.fx.books')), kind: 'amount', numeric: true, value: (r) => base(r.bookChfMinor), render: (r) => amount(r.bookChfMinor, reval.baseCurrency) },
          ]}
        />
      )}
      {rows.some((r) => r.worth !== null) && (
        <div className="clo-calc" data-testid="fx-calculated">
          <p className="clo-line clo-dim">
            {t('closing.fx.calculated')}
            <Tooltip content={t('closing.fx.formula')}>
              <span className="clo-an" tabIndex={0} role="img" aria-label={t('closing.fx.formula')}>
                <InfoGlyph size={16} />
              </span>
            </Tooltip>
          </p>
          <Records<Row>
            id="closing-fx-calculated"
            caption={t('closing.fx.calculated')}
            rows={rows.filter((r) => r.worth !== null)}
            rowKey={(r) => r.id}
            columns={[
              { ...account, render: (r) => <div className="clo-stack" data-worth={r.id}>{r.name}</div> },
              { key: 'rate', label: t('fx.rate'), kind: 'text', numeric: true, wide: true, spare: true, value: (r) => r.by, render: (r) => r.by ?? '' },
              { key: 'new', label: inBase(t('closing.fx.new')), kind: 'amount', numeric: true, value: (r) => base(r.worth), render: (r) => (r.worth === null ? '' : amount(r.worth, reval.baseCurrency)) },
              { key: 'difference', label: t('closing.items.difference'), kind: 'amount', numeric: true, value: (r) => base(r.worth === null ? null : r.worth - r.bookChfMinor), render: (r) => (r.worth === null ? '' : <Difference minor={r.worth - r.bookChfMinor} currency={reval.baseCurrency} showCurrency={!narrow} />) },
            ]}
            footer={
              total === null
                ? undefined
                : [
                    { key: 'account', content: t('closing.fx.total') },
                    { key: 'difference', content: <span data-testid="fx-total"><Difference minor={total} currency={reval.baseCurrency} /></span> },
                  ]
            }
          />
        </div>
      )}
      {leftAlone.length > 0 && (
        <Records<Left>
          id="closing-fx-undecided"
          caption={t('closing.fx.undecided')}
          rows={leftAlone}
          rowKey={(p) => `${p.accountNumber}-${p.currency ?? ''}-${p.reason}`}
          columns={[
            { key: 'account', label: t('closing.fx.undecided'), kind: 'text', fill: true, value: nameOf, render: (p) => <div className="clo-stack" data-undecided={p.currency === undefined ? p.accountNumber : `${p.accountNumber}-${p.currency}`}>{nameOf(p)}</div> },
            // Empty in every row where only accounts are named that hold these francs in no currency.
            ...(leftAlone.some((p) => p.currency !== undefined) ? [{ key: 'fc', label: t('closing.fx.foreign'), kind: 'amount', numeric: true, wide: true, spare: true, value: (p) => (p.currency === undefined || p.fcAmountMinor === undefined ? null : { minor: p.fcAmountMinor, currency: p.currency }), render: (p) => (p.currency === undefined || p.fcAmountMinor === undefined ? '' : formatMoney(p.fcAmountMinor, p.currency)) } satisfies RecordColumn<Left>] : []),
            // Without room both stand below the name, so the choice keeps its place in the row.
            { key: 'why', label: t('closing.fx.why'), kind: 'text', under: true, value: whyOf, render: (p) => <span className="clo-why">{whyOf(p)}</span> },
            { key: 'about', label: t('closing.items.difference'), kind: 'amount', numeric: true, under: true, value: (p) => base(p.aboutMinor), render: (p) => (p.aboutMinor === null ? '' : <Difference minor={p.aboutMinor} currency={reval.baseCurrency} />) },
          ]}
          act={{
            label: t('account.fxRevaluation.label'),
            render: (p) => p.reason === 'not_in_run' ? null : (
              <Select
                value={p.mode}
                disabled={busy || !canDecide || locked !== null}
                onChange={(mode) => void decide(p, mode)}
                options={FX_REVALUATION_MODES.map((value) => ({ value, label: t(`account.fxRevaluation.${value}`) }))}
                ariaLabel={`${t('account.fxRevaluation.label')}: ${nameOf(p)}`}
              />
            ),
          }}
        />
      )}
      {refused !== null && (words(refused) === null ? <ErrorBanner error={refused} /> : <p role="alert" className="clo-refused">{words(refused)}</p>)}
      {posted && reversalDate !== null && <p className="clo-line clo-dim">{t('closing.fx.back', { date: formatDate(reversalDate) })}</p>}
      {reversed && <p className="clo-line clo-dim">{t('closing.fx.onlyOnce', { date: formatDate(periodEnd) })}</p>}
      <div className="clo-acts">
        {!posted && !reversed && rows.length > 0 && (
          <WithReason off={off} tip={tip}>
            <button {...single(pressable(off, busy, () => void post()))} className={off === null ? 'btn btn--accent' : 'btn btn--secondary'} data-money-commit={off === null ? 'post_fx_revaluation' : undefined}>
              {off?.lock === true && <LockGlyph size={16} />}
              {t('closing.fx.post')}
            </button>
          </WithReason>
        )}
        {posted && typeof runId === 'string' && <ActButton label={t('closing.act.reverse')} off={right ?? (canCancel ? null : { reason: t('closing.fx.needsCancel'), lock: true }) ?? (locked === null ? null : { reason: locked, lock: true })} busy={busy} onClick={() => setAsking(true)} />}
        <OpenLink to="/wechselkurse" back={here}>
          {t('closing.open.rates')}
        </OpenLink>
        <NotNeeded step={step} acts={acts} locked={locked} />
      </div>
      {asking && (
        <Modal
          open
          onClose={() => setAsking(false)}
          title={t('closing.fx.reverseTitle')}
          closeLabel={t('period.closeDialog')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setAsking(false)}>
                {t('accruals.cancel')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void reverse()}>
                {t('closing.act.reverse')}
              </button>
            </>
          }
        >
          <ConsequenceLine verb="fx_revaluation_reverse" />
          {once && <p>{t('closing.fx.onlyOnce', { date: formatDate(periodEnd) })}</p>}
        </Modal>
      )}
    </>
  );
}
