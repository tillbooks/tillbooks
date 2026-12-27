/**
 * The slip of one customer (J02 US-J02.10): what is with them, what came back, what is lost, what stays. The owner picked
 * «Rechenzeile» (26.12.2026) and was shown two more forms of the same slip, which `containers.slip` switches to:
 *
 *  - `sum_line` (default): each line reads as the sum it is, the counts are typed, and beside it stands what will be booked.
 *  - `slip`: counters under their heads, each column ends in its own amount and its own button.
 *  - `by_invoice`: the same, with the invoices the containers left with under each of them.
 *
 * Every amount is the engine's plan (`container_balance` with `back` and `kept`), so what stands here is what the press books.
 */
import type { ReactNode } from 'react';

import { DateField } from '../../components/DateField';
import { Select, type SelectOption } from '../../components/Select';
import { Tooltip } from '../../components/Tooltip';
import { VOCABULARY, DashGlyph, PlusGlyph, WarnTriangleGlyph } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { refusalText } from '../../components/states';
import { formatDate, useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { plainNumber } from '../../lib/plainNumber';
import { amount, countOf, digits, pieces, type Customer, type Detail, type Entry, type Held, type OutLine, type PlanLine, type Proposal, type Size, type SlipForm } from './containers';

const AgentGlyph = VOCABULARY.agent.glyph;
type Side = 'back' | 'lost';

export interface SlipProps {
  customer: Customer;
  form: SlipForm;
  size: Size;
  /** The room of the slip itself, for the columns that leave first. */
  tight: boolean;
  detail: Detail | null;
  /** The plan in `detail` answers what is typed now. */
  settled: boolean;
  entry: Entry;
  onEntry: (next: Entry) => void;
  /** The names of all containers, so «Harasse» is only said where one container is a Harass. */
  names: readonly string[];
  /** `containers.return_note`. */
  issues: boolean;
  can: { back: boolean; backRight: 'issue' | 'post'; lost: boolean; decide: boolean };
  busy: boolean;
  /** No answer yet to what was pressed: the fields wait with the buttons. */
  silent: boolean;
  /** What the engine refused when a button was pressed. */
  refused: { side: Side; error: Err } | null;
  proposals: { back?: Proposal | undefined; lost?: Proposal | undefined };
  taxes: readonly TaxOption[];
  today: string;
  asOf: string | null;
  onToday: () => void;
  onBook: (side: Side) => void;
  onDecline: (p: Proposal) => void;
}

/** A VAT code a kept deposit can carry: its words in the list and, closed, its rate alone. */
export interface TaxOption {
  code: string;
  label: string;
  short: string;
}

interface Line {
  held: Held;
  back: number;
  lost: number;
  over: boolean;
  rest: number;
}

/** Everything one slip shows, worked out once: what was counted, what may be pressed. */
function read(p: SlipProps) {
  const lines: Line[] = p.customer.held.map((held) => {
    const back = countOf(p.entry.back[held.itemId]);
    const lost = countOf(p.entry.lost[held.itemId]);
    return { held, back, lost, over: back + lost > held.free, rest: held.free - back - lost };
  });
  const over = lines.some((l) => l.over);
  const plan = over ? null : (p.detail?.plan ?? null);
  const counted = (side: Side): boolean => !over && lines.some((l) => l[side] > 0);
  const back = counted('back') && plan !== null && plan.back.notes.length + (plan.back.refusal === null ? 0 : 1) > 0 ? plan.back : null;
  const lost = counted('lost') && plan !== null && plan.kept.lines.length + (plan.kept.refusal === null ? 0 : 1) > 0 ? plan.kept : null;
  const needsTax = lost !== null && lost.refusal?.error === 'needs_tax_code';
  const codes = lost?.taxCodes ?? [];
  return { lines, over, plan, back, lost, needsTax, codes, tax: p.entry.tax ?? (codes.length === 1 ? (codes[0] ?? null) : null) };
}
type Reading = ReturnType<typeof read>;

const setCount = (p: SlipProps, side: Side, itemId: string, typed: string) => p.onEntry({ ...p.entry, [side]: { ...p.entry[side], [itemId]: digits(typed) } });

/** What a piece costs: one price, or every price it was charged at, the oldest first. */
const pricesOf = (detail: Detail | null, itemId: string): string => [...new Set((detail?.lines ?? []).filter((l) => l.itemId === itemId && l.stillOut > 0).map((l) => l.unitMinor))].map(amount).join(', ');

/** What stops, in red, with the way on when there is one. */
export function Stop({ onPress, children }: { onPress?: (() => void) | undefined; children: ReactNode }) {
  const inside = (
    <>
      <WarnTriangleGlyph size={16} aria-hidden="true" />
      <span>{children}</span>
    </>
  );
  return onPress === undefined ? (
    <span className="containers__stop" role="alert">
      {inside}
    </span>
  ) : (
    <button type="button" className="containers__stop" onClick={onPress}>
      {inside}
    </button>
  );
}

/** A button that books. Without the right it stands dashed with a padlock, before its time grey, each with its cause on hover. */
export function Act({ label, tone, can = true, right, wait = null, busy = false, onPress }: { label: string; tone: 'ink' | 'primary' | 'secondary'; can?: boolean; right: string; wait?: string | null; busy?: boolean; onPress: () => void }) {
  const t = useT();
  if (!can) {
    return (
      <Tooltip content={t('containers.noRight', { right })}>
        <button type="button" className="btn containers__locked" aria-disabled="true">
          <LockGlyph size={16} />
          {label}
        </button>
      </Tooltip>
    );
  }
  if (wait !== null) {
    return (
      <Tooltip content={wait}>
        <button type="button" className="btn containers__wait" aria-disabled="true">
          {label}
        </button>
      </Tooltip>
    );
  }
  return (
    <button type="button" className={`btn ${tone === 'primary' ? 'btn--primary' : tone === 'ink' ? 'containers__ink' : 'btn--secondary'}`} aria-disabled={busy || undefined} onClick={busy ? undefined : onPress}>
      {label}
    </button>
  );
}

const nameOfField = (t: ReturnType<typeof useT>, side: Side, name: string) => t(`containers.slip.field.${side}`, { name });

function Typed({ p, line, side }: { p: SlipProps; line: Line; side: Side }) {
  const t = useT();
  const wrong = line.over && line[side] > 0;
  return (
    <input
      className="field t-num containers__count"
      inputMode="numeric"
      autoComplete="off"
      placeholder="0"
      aria-label={nameOfField(t, side, line.held.name)}
      aria-invalid={wrong || undefined}
      readOnly={!p.can[side] || p.silent}
      value={p.entry[side][line.held.itemId] ?? ''}
      onChange={(e) => setCount(p, side, line.held.itemId, e.target.value)}
      onFocus={(e) => e.target.select()}
    />
  );
}

function Stepper({ p, line, side }: { p: SlipProps; line: Line; side: Side }) {
  const t = useT();
  const { held } = line;
  const value = line[side];
  const most = Math.max(0, held.free - line[side === 'back' ? 'lost' : 'back']);
  const name = nameOfField(t, side, held.name);
  const step = (n: number) => setCount(p, side, held.itemId, n === 0 ? '' : String(n));
  return (
    <span className="containers__step" data-invalid={(line.over && value > 0) || undefined}>
      <button type="button" disabled={value <= 0 || !p.can[side] || p.silent} onClick={() => step(value - 1)}>
        <DashGlyph size={16} />
        <span className="visually-hidden">{t('containers.slip.less', { name })}</span>
      </button>
      <Typed p={p} line={line} side={side} />
      <button type="button" disabled={value >= most || !p.can[side] || p.silent} onClick={() => step(value + 1)}>
        <PlusGlyph size={16} />
        <span className="visually-hidden">{t('containers.slip.more', { name })}</span>
      </button>
    </span>
  );
}

/** Too many: the line that stops offers the number that works. */
function TooMany({ p, line }: { p: SlipProps; line: Line }) {
  const t = useT();
  if (!line.over) return null;
  const { free, itemId } = line.held;
  const beside = line.back > 0 && line.back < free;
  const back = Math.min(line.back, free);
  const n = plainNumber(beside ? free - back : free);
  const take = () => p.onEntry({ ...p.entry, back: { ...p.entry.back, [itemId]: back === 0 ? '' : String(back) }, lost: { ...p.entry.lost, [itemId]: free - back === 0 ? '' : String(free - back) } });
  return <Stop onPress={take}>{beside ? t('containers.slip.overBeside', { back: plainNumber(back), n }) : t(free === 1 ? 'containers.slip.over1' : 'containers.slip.over', { n })}</Stop>;
}

const Rest = ({ line }: { line: Line }) => (line.rest < 0 ? <span className="containers__neg">{`−${plainNumber(-line.rest)}`}</span> : <>{plainNumber(line.rest)}</>);

/** What the engine says against a side of the slip, in words, with the day that works as one press. */
function Against({ p, r, side }: { p: SlipProps; r: Reading; side: Side }) {
  const t = useT();
  const pressed = p.refused?.side === side ? p.refused.error : null;
  const e = pressed ?? (side === 'back' ? r.back?.refusal : r.lost?.refusal) ?? null;
  if (e === null || e.error === 'needs_tax_code') return null;
  const firstDay = typeof e.firstDay === 'string' ? e.firstDay : null;
  if (side === 'lost' && firstDay !== null) {
    const early = e.reason === 'before_the_invoice' && e.issuedOn === firstDay;
    return (
      <Stop onPress={() => p.onEntry({ ...p.entry, day: firstDay })}>
        {early ? t('containers.slip.early', { number: String(e.invoiceNumber ?? ''), date: formatDate(firstDay) }) : t('containers.slip.notThen', { date: formatDate(firstDay) })}
      </Stop>
    );
  }
  if (e.error === 'deposit_written_off') return <Stop>{t('containers.slip.writtenOff', { number: String(e.invoiceNumber ?? ''), amount: amount(Number(e.payableMinor ?? 0)) })}</Stop>;
  return <Stop>{refusalText(t, e, { own: 'containers.errors' })}</Stop>;
}

const Said = ({ of }: { of: Proposal | undefined }) => {
  const t = useT();
  return of === undefined ? null : (
    <span className="containers__said">
      <AgentGlyph size={16} aria-hidden="true" />
      <span>{of.reason ?? t('containers.slip.proposed')}</span>
    </span>
  );
};

/** «Gutschrift entwerfen», or «Annehmen» for what an agent proposes. `full`: with how many there will be. */
function BackAct({ p, r, full = false }: { p: SlipProps; r: Reading; full?: boolean }) {
  const t = useT();
  const n = r.back?.notes.length ?? 0;
  const verb = p.issues ? 'issue' : 'draft';
  const label = p.proposals.back !== undefined && r.back !== null ? t('containers.slip.accept') : full && n > 1 ? t(`containers.slip.back.${verb}N`, { n: String(n) }) : t(`containers.slip.back.${verb}`);
  const wait = r.back === null ? t('containers.slip.back.wait') : r.back.refusal !== null ? t('containers.slip.fixFirst') : null;
  return <Act label={label} tone={p.issues ? 'primary' : 'ink'} can={p.can.back && (p.proposals.back === undefined || p.can.decide)} right={t(p.can.back ? 'containers.right.decide' : `containers.right.${p.can.backRight}`)} wait={wait} busy={p.busy || !p.settled} onPress={() => p.onBook('back')} />;
}

function KeepAct({ p, r }: { p: SlipProps; r: Reading }) {
  const t = useT();
  const wait = r.lost === null ? t('containers.slip.lost.wait') : r.needsTax ? t('containers.slip.lost.waitTax') : r.lost.refusal !== null ? t('containers.slip.fixFirst') : null;
  return <Act label={p.proposals.lost !== undefined && r.lost !== null ? t('containers.slip.accept') : t('containers.slip.lost.act')} tone="primary" can={p.can.lost && (p.proposals.lost === undefined || p.can.decide)} right={t(p.can.lost ? 'containers.right.decide' : 'containers.right.post')} wait={wait} busy={p.busy || !p.settled} onPress={() => p.onBook('lost')} />;
}

function Decline({ p, of }: { p: SlipProps; of: Proposal | undefined }) {
  const t = useT();
  if (of === undefined) return null;
  return <Act label={t('containers.slip.decline')} tone="secondary" can={p.can.decide} right={t('containers.right.decide')} busy={p.busy} onPress={() => p.onDecline(of)} />;
}

/** The day and the VAT code of a kept deposit: fields, or the plain words without the right to book. */
export function KeepDay({ p }: { p: SlipProps }) {
  const t = useT();
  const day = p.entry.day ?? p.today;
  return (
    <span className="containers__lf">
      <span className="containers__lab">{t('containers.slip.day')}</span>
      {p.can.lost ? (
        <DateField value={day} max={p.today} draft ariaLabel={t('containers.slip.day')} onChange={(next) => p.onEntry({ ...p.entry, day: next })} />
      ) : (
        <span className="containers__ro t-num">{formatDate(day)}</span>
      )}
    </span>
  );
}

export function KeepTax({ p, r }: { p: SlipProps; r: Reading }) {
  const t = useT();
  if (r.lost !== null && !r.lost.taxed) return null;
  const chosen = p.taxes.find((o) => o.code === r.tax);
  const mixed = p.entry.tax === null && r.codes.length > 1 && !r.codes.includes(null);
  const options: SelectOption[] = p.taxes.map((o) => ({ value: o.code, label: o.label }));
  return (
    <span className="containers__lf">
      <span className="containers__lab">{t('containers.slip.tax')}</span>
      {p.can.lost ? (
        <Select value={r.tax ?? ''} options={options} popMinWidth={208} {...(chosen === undefined ? {} : { displayLabel: chosen.short })} placeholder={mixed ? t('containers.slip.taxMixed') : t('containers.slip.taxChoose')} ariaLabel={t('containers.slip.taxLabel')} onChange={(code) => p.onEntry({ ...p.entry, tax: code })} />
      ) : (
        <span className="containers__ro">{chosen?.short ?? (mixed ? t('containers.slip.taxMixed') : t('containers.slip.taxMissing'))}</span>
      )}
    </span>
  );
}

const KeepFields = ({ p, r }: { p: SlipProps; r: Reading }) => (
  <span className="containers__kf">
    <KeepDay p={p} />
    <KeepTax p={p} r={r} />
  </span>
);

/** What will be booked, before anything is pressed (`sum_line`). */
function Book({ p, r }: { p: SlipProps; r: Reading }) {
  const t = useT();
  const cur = t('containers.cur');
  const row = (label: ReactNode, value: string, look = '') => (
    <div className={`containers__bl ${look}`}>
      <span>{label}</span>
      <span className="t-num">{value}</span>
    </div>
  );
  const of = (l: PlanLine) => t('containers.slip.at', { pieces: pieces(plainNumber(l.qty), l.qty === 1, l.name, p.names), price: amount(l.unitMinor) });
  return (
    <aside className="containers__bk" aria-label={t('containers.slip.book')} aria-busy={!p.settled || undefined}>
      {r.back !== null && (
        <section>
          <h3>{r.back.notes.length > 1 ? t('containers.slip.notesN', { n: String(r.back.notes.length) }) : t('containers.slip.note')}</h3>
          <Said of={p.proposals.back} />
          {r.back.notes.map((n) => (
            <div key={n.invoiceId}>
              <div className="containers__lab t-num">{t('containers.slip.to', { number: n.number })}</div>
              {n.lines.map((l) => (
                <div key={`${l.itemId}:${l.unitMinor}`}>{row(of(l), amount(l.amountMinor))}</div>
              ))}
            </div>
          ))}
          {r.back.notes.length > 0 && row(t('containers.slip.total', { cur }), amount(r.back.amountMinor), 'is-total')}
          <Against p={p} r={r} side="back" />
          <div className="containers__b2">
            <Decline p={p} of={p.proposals.back} />
            <BackAct p={p} r={r} full />
          </div>
        </section>
      )}
      {r.lost !== null && (
        <section>
          <h3>{t('containers.slip.kept')}</h3>
          <Said of={p.proposals.lost} />
          {r.lost.lines.map((l) => (
            <div key={`${l.itemId}:${l.unitMinor}`}>{row(of(l), amount(l.amountMinor))}</div>
          ))}
          {r.lost.lines.length > 0 && row(t('containers.slip.total', { cur }), amount(r.lost.amountMinor), 'is-total')}
          {r.lost.taxed && r.lost.taxMinor !== null && row(t('containers.slip.taxIn', { cur }), amount(r.lost.taxMinor), 'is-dim')}
          <KeepFields p={p} r={r} />
          <Against p={p} r={r} side="lost" />
          <div className="containers__b2">
            <Decline p={p} of={p.proposals.lost} />
            <KeepAct p={p} r={r} />
          </div>
        </section>
      )}
      {r.back === null && r.lost === null && <p className="containers__dim">{t(r.over ? 'containers.slip.tooMany' : 'containers.slip.nothing')}</p>}
    </aside>
  );
}

const OutNow = ({ held }: { held: Held }) => {
  const t = useT();
  return (
    <>
      {plainNumber(held.free)}
      {held.drafts > 0 && <small>{t('containers.slip.inDraft', { n: plainNumber(held.drafts) })}</small>}
    </>
  );
};

/** `sum_line`: with the customer, less back, less lost, is what stays. */
function SumRows({ p, r }: { p: SlipProps; r: Reading }) {
  const t = useT();
  const sign = (s: string) => (
    <span className="containers__sign" aria-hidden="true">
      {s}
    </span>
  );
  return (
    <div className="containers__sg" data-form="sum">
      <div className="containers__tr is-head">
        <span>{t('containers.col.container')}</span>
        <span className="is-end">{t('containers.col.each', { cur: t('containers.cur') })}</span>
        <span className="is-end">{t('containers.col.with')}</span>
        <span />
        <span className="is-end">{t('containers.col.back')}</span>
        <span />
        <span className="is-end">{t('containers.col.lost')}</span>
        <span />
        <span className="is-end">{t('containers.col.stays')}</span>
      </div>
      {r.lines.map((l) => (
        <div key={l.held.itemId} className="containers__line">
          <div className="containers__tr">
            <span>{l.held.name}</span>
            <span className="is-end t-num">{pricesOf(p.detail, l.held.itemId)}</span>
            <span className="is-end t-num">
              <OutNow held={l.held} />
            </span>
            {sign('−')}
            <Typed p={p} line={l} side="back" />
            {sign('−')}
            <Typed p={p} line={l} side="lost" />
            {sign('=')}
            <span className="is-end t-num is-strong">
              <Rest line={l} />
            </span>
          </div>
          {l.over && (
            <div className="containers__over">
              <TooMany p={p} line={l} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

const freeOn = (l: OutLine): number => l.stillOut - l.drafts;

/** `slip` and `by_invoice`: a column ends in its sum, its fields and its button. */
function Columns({ p, r, byInvoice }: { p: SlipProps; r: Reading; byInvoice: boolean }) {
  const t = useT();
  const cur = t('containers.cur');
  const dated = byInvoice && !p.tight;
  const cells = (key: string, look: string, c: { name?: ReactNode; date?: string; each?: string; out?: ReactNode; back?: ReactNode; lost?: ReactNode; rest?: ReactNode }) => (
    <div key={key} className={`containers__tr ${look}`}>
      <span>{c.name}</span>
      {dated && <span className="t-num">{c.date}</span>}
      {!p.tight && <span className="is-end t-num">{c.each}</span>}
      <span className="is-end t-num">{c.out}</span>
      <span className="is-mid t-num">{c.back}</span>
      <span className="is-mid t-num">{c.lost}</span>
      <span className="is-end t-num">{c.rest}</span>
    </div>
  );
  const notes = r.back?.notes.length ?? 0;
  const tax = r.lost !== null && r.lost.taxed ? r.lost.taxMinor : null;
  return (
    <div className="containers__sg" data-form={dated ? 'invoice' : 'columns'} data-tight={p.tight || undefined}>
      {cells('head', 'is-head', { name: t(byInvoice ? 'containers.col.containerInvoice' : 'containers.col.container'), date: t('containers.col.date'), each: t('containers.col.each', { cur }), out: t('containers.col.with'), back: t('containers.col.back'), lost: t('containers.col.lost'), rest: t('containers.col.stays') })}
      {r.lines.map((l) => (
        <div key={l.held.itemId} className="containers__line">
          {cells('sum', '', {
            name: (
              <>
                {l.held.name}
                {p.tight && <small className="t-num">{t('containers.slip.each', { cur, price: pricesOf(p.detail, l.held.itemId) })}</small>}
              </>
            ),
            each: byInvoice ? '' : pricesOf(p.detail, l.held.itemId),
            out: <OutNow held={l.held} />,
            back: <Stepper p={p} line={l} side="back" />,
            lost: <Stepper p={p} line={l} side="lost" />,
            rest: <Rest line={l} />,
          })}
          {l.over && (
            <div className="containers__over">
              <TooMany p={p} line={l} />
            </div>
          )}
          {byInvoice &&
            (p.detail?.lines ?? [])
              .filter((o) => o.itemId === l.held.itemId && freeOn(o) > 0)
              .map((o) => {
                const takes = l.over ? undefined : r.plan?.takes.find((x) => x.documentId === o.documentId && x.position === o.position);
                const back = r.back === null ? 0 : (takes?.back ?? 0);
                const lost = r.lost === null ? 0 : (takes?.kept ?? 0);
                return cells(`${o.documentId}:${o.position}`, 'is-invoice', {
                  name: (
                    <>
                      <span className="t-num">{o.number}</span>
                      {!dated && <small className="t-num">{formatDate(o.day)}</small>}
                    </>
                  ),
                  date: formatDate(o.day),
                  each: amount(o.unitMinor),
                  out: plainNumber(freeOn(o)),
                  back: back > 0 ? plainNumber(back) : '',
                  lost: lost > 0 ? plainNumber(lost) : '',
                  rest: l.over ? '' : plainNumber(freeOn(o) - back - lost),
                });
              })}
        </div>
      ))}
      <Warnings p={p} r={r} />
      {(r.back !== null || r.lost !== null) && cells('sums', 'is-sums', { name: t('containers.slip.amount', { cur }), back: r.back === null ? '' : amount(r.back.amountMinor), lost: r.lost === null ? '' : amount(r.lost.amountMinor) })}
      {(notes > 1 || tax !== null) && cells('more', 'is-more', { back: notes > 1 ? t('containers.slip.notesN', { n: String(notes) }) : '', lost: tax === null ? '' : `${t('containers.slip.taxIn', { cur })} ${amount(tax)}` })}
      {(p.proposals.back ?? p.proposals.lost) !== undefined && (
        <div className="containers__saidRow">
          <Said of={p.proposals.back} />
          <Said of={p.proposals.lost} />
        </div>
      )}
      {r.lost !== null && cells('day', 'is-field', { lost: <KeepDay p={p} /> })}
      {r.lost !== null && r.lost.taxed && cells('tax', 'is-field', { lost: <KeepTax p={p} r={r} /> })}
      <div className="containers__tr is-acts">
        <span className="containers__no">
          <Decline p={p} of={p.proposals.back ?? p.proposals.lost} />
        </span>
        <BackAct p={p} r={r} />
        <KeepAct p={p} r={r} />
        <span />
      </div>
    </div>
  );
}

function Warnings({ p, r }: { p: SlipProps; r: Reading }) {
  return (
    <div className="containers__warns">
      <Against p={p} r={r} side="back" />
      <Against p={p} r={r} side="lost" />
    </div>
  );
}

/** A phone reads the slip container by container. */
function PhoneRows({ p, r, byInvoice }: { p: SlipProps; r: Reading; byInvoice: boolean }) {
  const t = useT();
  return (
    <>
      {r.lines.map((l) => (
        <div key={l.held.itemId} className="containers__slp">
          <b>
            {l.held.name}
            <small className="t-num">{t('containers.slip.each', { cur: t('containers.cur'), price: pricesOf(p.detail, l.held.itemId) })}</small>
            {byInvoice &&
              (p.detail?.lines ?? [])
                .filter((o) => o.itemId === l.held.itemId && freeOn(o) > 0)
                .map((o) => <small key={`${o.documentId}:${o.position}`} className="t-num">{`${o.number}, ${formatDate(o.day)}: ${plainNumber(freeOn(o))}`}</small>)}
          </b>
          <span className="containers__stay t-num">{l.over ? <Rest line={l} /> : t('containers.slip.stayOf', { n: plainNumber(l.rest), of: plainNumber(l.held.free) })}</span>
          <span className="containers__lab">{t('containers.col.back')}</span>
          <Stepper p={p} line={l} side="back" />
          <span className="containers__lab">{t('containers.col.lost')}</span>
          <Stepper p={p} line={l} side="lost" />
          {l.over && (
            <div className="containers__over">
              <TooMany p={p} line={l} />
            </div>
          )}
        </div>
      ))}
    </>
  );
}

function PhoneActs({ p, r }: { p: SlipProps; r: Reading }) {
  const t = useT();
  const cur = t('containers.cur');
  const notes = r.back?.notes.length ?? 0;
  return (
    <>
      <Warnings p={p} r={r} />
      <Said of={p.proposals.back ?? p.proposals.lost} />
      <div className="containers__ln">
        <span>
          {t('containers.col.back')}
          {notes > 1 && <small>{t('containers.slip.notesN', { n: String(notes) })}</small>}
        </span>
        <b className="t-num">{`${cur} ${amount(r.back?.amountMinor ?? 0)}`}</b>
        <Decline p={p} of={p.proposals.back} />
        <BackAct p={p} r={r} />
      </div>
      <div className="containers__ln">
        <span>
          {t('containers.col.lost')}
          {r.lost !== null && r.lost.taxed && r.lost.taxMinor !== null && <small className="t-num">{`${t('containers.slip.taxIn', { cur })} ${amount(r.lost.taxMinor)}`}</small>}
        </span>
        <b className="t-num">{`${cur} ${amount(r.lost?.amountMinor ?? 0)}`}</b>
        {r.lost !== null && <KeepFields p={p} r={r} />}
        <Decline p={p} of={p.proposals.lost} />
        <KeepAct p={p} r={r} />
      </div>
    </>
  );
}

export function Slip(p: SlipProps) {
  const t = useT();
  if (p.asOf !== null) {
    return (
      <div className="containers__past">
        <span>{t('containers.past.line', { date: formatDate(p.asOf) })}</span>
        <button type="button" className="btn btn--secondary" onClick={p.onToday}>
          {t('containers.past.today')}
        </button>
      </div>
    );
  }
  if (p.customer.held.length === 0) return <div className="containers__none">{t('containers.slip.allBack')}</div>;
  const r = read(p);
  const byInvoice = p.form === 'by_invoice';
  if (p.form === 'sum_line') {
    return p.size === 'phone' ? (
      <>
        <PhoneRows p={p} r={r} byInvoice={false} />
        <Book p={p} r={r} />
      </>
    ) : (
      <div className="containers__rb" data-one={p.tight || undefined}>
        <SumRows p={p} r={r} />
        <Book p={p} r={r} />
      </div>
    );
  }
  return p.size === 'phone' ? (
    <>
      <PhoneRows p={p} r={r} byInvoice={byInvoice} />
      <PhoneActs p={p} r={r} />
    </>
  ) : (
    <Columns p={p} r={r} byInvoice={byInvoice} />
  );
}

export { read as readSlip, Warnings, BackAct, KeepAct, Decline, Said, TooMany, Typed };
export type { Line, Reading };
