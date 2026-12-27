/**
 * D03 US-D03.15 (row ful-partial, D235): «Ausliefern», line by line. One quantity per open line, prefilled with
 * what is still open and lowerable to ship part of it; a zero leaves the line out. The ship day (US-D03.12,
 * `delivery_note_issue.shippedOn`) is the issue day unless the person sets an earlier one.
 *
 * The dialog sends exactly the lines it shows with a quantity above zero, never an empty list: the engine reads an
 * empty `lines[]` as "every open line", so all-zero is refused here as `no_lines` before anything is written. The
 * engine is still the gate: `over_delivery` and `insufficient_stock` come back and mark their line.
 *
 * US-D03.44: a line whose item is followed by lot or serial number shows, below its name, what lies at the chosen place
 * and may leave today, filled in with what expires first (`delivery_note_lots`, the engine's own suggestion).
 *
 * US-D03.55: a lot with fewer days left than this customer needs says so and is never filled in; under
 * `delivery_notes.days_left` = refuse a chosen one asks the reason.
 */
import { Fragment, useEffect, useState, type ReactNode } from 'react';

import { formatDate, useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { DialogAct } from '../../components/DialogAct';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { ErrorBanner } from '../../components/states';
import { Status } from '../../components/Status';
import { bookToday } from '../../lib/bookDay';
import { EMPTY_PARCEL, ParcelFields, parcelInput, type ParcelInput } from './ParcelFields';

export interface DeliverLine {
  id: string;
  name: string;
  /** The still open quantity in thousandths. */
  openQty: number;
}

/** US-D03.44: one lot or serial number at the place; `lineQty` is what it covers of the order line, in thousandths. */
export interface LotChoice {
  lotId: string | null;
  lotNumber: string | null;
  expiry: string | null;
  serialId: string | null;
  serialNumber: string | null;
  /** Kept for somebody: never filled in, a person may still tick it. */
  reserved?: boolean;
  lineQty: number;
}

/** What `delivery_note_lots` answers for one line. */
export interface LotLine {
  soLineId: string;
  choices: LotChoice[];
  suggested: { lotId: string | null; serialId: string | null; qty: number }[];
  /** US-D03.55: how many days a lot must still be good for at this customer on the day it leaves; absent: any. */
  daysNeeded?: number;
}

export interface DeliverRequest {
  locationId: string;
  shippedOn: string | null;
  /** US-D03.49: why a ship day far back is booked, under `delivery_notes.old_ship_day` = refuse. */
  oldShipDayReason?: string;
  /** US-D03.55: why a lot with too few days left is sent, under `delivery_notes.days_left` = refuse. */
  shortDatedReason?: string;
  lines: { soLineId: string; qty: number; lotId?: string; serialId?: string }[];
  /** US-D03.39: draft the invoice in the same act. */
  invoice?: true;
  /** D235 W4 (US-D03.29): the parcel, only the fields filled in (absent: nothing recorded). */
  shipping?: ParcelInput;
}

export interface DeliverDialogProps {
  orderNumber: string;
  lines: readonly DeliverLine[];
  locations: readonly { id: string; name: string }[];
  /** US-D03.44: the lots and serial numbers of the order's lines at a place; absent, or an Err, when none can be read. */
  readLots?: (locationId: string) => Promise<LotLine[] | Err>;
  /** Runs the delivery; answers the engine's refusal, or null when the note is issued. */
  onDeliver: (request: DeliverRequest) => Promise<Err | null>;
  onClose: () => void;
  errorText: (error: Err) => string;
  /** D235 US-D03.17: the own fields of the Lieferschein, rendered by the host (G00). */
  extra?: ReactNode;
  /** The key of a required own field still empty, checked before anything is written; null when none. */
  requiredMissing?: () => string | null;
  /** D235 W4 (US-D03.29): show the parcel fields (person pref `sales_orders.parcel_fields`, off by default). */
  parcelFields?: boolean;
  /** US-D03.39: offer the delivery together with its invoice (`sales_orders.deliver_and_invoice`). */
  withInvoice?: boolean;
  /** US-D03.49: from how many days back the ship day is far back, and what the book does about it; absent: nothing. */
  oldShipDay?: { mode: string; days: number };
  /** US-D03.55: a chosen lot with too few days left asks the reason. */
  asksShortDated?: boolean;
}

/** Whole days from one calendar day to another. */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** Units on screen, thousandths on the wire (D01 counts whole units). */
const toUnits = (milli: number) => String(milli / 1000);

/** US-D03.55: the days a lot has left on the ship day when that is fewer than the customer needs, else null. */
function daysShort(line: LotLine, c: LotChoice, shipDay: string): number | null {
  if (line.daysNeeded === undefined || c.expiry === null) return null;
  const left = daysBetween(shipDay, c.expiry);
  return left < line.daysNeeded ? left : null;
}

const lotKey = (soLineId: string, c: { lotId: string | null; serialId: string | null }) => JSON.stringify([soLineId, c.lotId, c.serialId]);

/** Both reasons of one delivery go into one text of 500 characters, with «; » between them. */
const REASON_LENGTH = 249;

/** Whether some of a lot is taken that keeps fewer days than this customer needs. */
const takenShort = (line: LotLine, c: LotChoice, shipDay: string, qty: Record<string, string>): boolean => Number(qty[lotKey(line.soLineId, c)] ?? '') > 0 && daysShort(line, c, shipDay) !== null;

/** The sum of a line that is delivered by lot, and below it one row per lot or serial number at the place. `reason` stands under the first short one taken. */
function LotRows({ line, lots, shipDay, qty, bad, reason, onChange }: { line: DeliverLine; lots: LotLine; shipDay: string; qty: Record<string, string>; bad: boolean; reason: ReactNode; onChange: (key: string, value: string) => void }) {
  const t = useT();
  const { choices } = lots;
  const sum = choices.reduce((n, c) => n + (Number(qty[lotKey(line.id, c)] ?? '') || 0), 0);
  const asksAt = reason === null ? undefined : choices.find((c) => takenShort(lots, c, shipDay, qty));
  return (
    <>
      <span className="so-deliver-sum t-num">{sum}</span>
      {choices.length === 0 && <span className="so-lot-none">{t('so.deliver.noLots')}</span>}
      {choices.map((c) => {
        const key = lotKey(line.id, c);
        const name = [c.lotNumber, c.serialNumber].filter((x) => x !== null).join(' · ');
        const short = daysShort(lots, c, shipDay);
        return (
          <Fragment key={key}>
            <div className="so-deliver-line">
              <span className="so-lot-name">
                {name}
                {c.serialId === null && <span className="so-dim">{t('so.deliver.inStock', { quantity: toUnits(c.lineQty) })}</span>}
                {c.reserved === true && <span className="so-dim">{t('so.deliver.reserved')}</span>}
                {c.expiry !== null && <span className="so-dim">{t('so.deliver.goodUntil', { day: formatDate(c.expiry) })}</span>}
              </span>
              {c.serialId === null ? (
                <input
                  type="number"
                  min="0"
                  max={toUnits(c.lineQty)}
                  step="1"
                  className="field so-line-qty t-num"
                  aria-label={`${t('so.field.qty')} ${line.name} ${name}`}
                  aria-invalid={bad ? true : undefined}
                  value={qty[key] ?? ''}
                  onChange={(e) => onChange(key, e.target.value)}
                />
              ) : (
                <input
                  type="checkbox"
                  className="so-lot-check"
                  aria-label={`${line.name} ${name}`}
                  aria-invalid={bad ? true : undefined}
                  checked={(qty[key] ?? '') !== ''}
                  onChange={(e) => onChange(key, e.target.checked ? toUnits(c.lineQty) : '')}
                />
              )}
            </div>
            {short !== null && (
              <span className="so-lot-short">
                <Status kind="warn" label={short < 0 ? t('so.deliver.expired') : t('so.deliver.daysShort', { left: short, needed: lots.daysNeeded as number })} />
              </span>
            )}
            {c === asksAt && <div className="so-lot-reason">{reason}</div>}
          </Fragment>
        );
      })}
    </>
  );
}

export function DeliverDialog({ orderNumber, lines, locations, readLots, onDeliver, onClose, errorText, extra, requiredMissing, parcelFields = false, withInvoice = false, oldShipDay, asksShortDated = false }: DeliverDialogProps) {
  const t = useT();
  const [locationId, setLocationId] = useState(locations.length === 1 ? (locations[0] as { id: string }).id : '');
  const [shippedOn, setShippedOn] = useState<string | null>(null);
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.id, toUnits(l.openQty)])));
  const [error, setError] = useState<Err | null>(null);
  const [badLine, setBadLine] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [parcel, setParcel] = useState({ ...EMPTY_PARCEL });
  const [reasons, setReasons] = useState({ shipDay: '', shortDated: '' });
  const today = bookToday();
  const farBack = oldShipDay !== undefined && oldShipDay.mode !== 'off' && shippedOn !== null && daysBetween(shippedOn, today) > oldShipDay.days;
  const asksDayReason = farBack && oldShipDay.mode === 'refuse';
  // US-D03.44: `null` while the lots of the chosen place are read; a line that is in it is delivered by lot.
  const [lots, setLots] = useState<LotLine[] | null>(readLots === undefined ? [] : null);
  const [lotQty, setLotQty] = useState<Record<string, string>>({});
  const [reading, setReading] = useState(0);
  /** The line whose short lot asks for the reason, once for all of them. */
  const shortLine = asksShortDated ? (lots ?? []).find((l) => l.choices.some((c) => takenShort(l, c, shippedOn ?? today, lotQty))) : undefined;
  const asksLotReason = shortLine !== undefined;
  useEffect(() => {
    if (readLots === undefined || locationId === '') return;
    let current = true;
    setLots(null);
    void readLots(locationId).then((answer) => {
      if (!current) return;
      if (!Array.isArray(answer)) {
        // Without the lots every line keeps its plain quantity; the engine asks for a lot where it needs one, and then
        // they are read again.
        setError(answer);
        setLots([]);
        return;
      }
      // A lot smaller than one unit of the line (a box of 12) covers nothing of it.
      setLots(answer.map((l) => ({ ...l, choices: l.choices.filter((c) => c.lineQty > 0) })));
      setLotQty(Object.fromEntries(answer.flatMap((l) => l.suggested.map((s) => [lotKey(l.soLineId, s), toUnits(s.qty)]))));
    });
    return () => {
      current = false;
    };
  }, [readLots, locationId, reading]);

  const submit = async (invoice: boolean) => {
    setError(null);
    setBadLine(null);
    const sent: DeliverRequest['lines'] = [];
    for (const l of lines) {
      const own = lots?.find((x) => x.soLineId === l.id);
      if (own !== undefined) {
        for (const c of own.choices) {
          const raw = (lotQty[lotKey(l.id, c)] ?? '').trim();
          const units = raw === '' ? 0 : Number(raw);
          if (!Number.isInteger(units) || units < 0) {
            setError({ ok: false, error: 'invalid_qty' } as Err);
            setBadLine(l.id);
            return;
          }
          if (units > 0) sent.push({ soLineId: l.id, qty: units * 1000, ...(c.lotId === null ? {} : { lotId: c.lotId }), ...(c.serialId === null ? {} : { serialId: c.serialId }) });
        }
        continue;
      }
      const raw = (qty[l.id] ?? '').trim();
      const units = raw === '' ? 0 : Number(raw);
      if (!Number.isInteger(units) || units < 0) {
        setError({ ok: false, error: 'invalid_qty' } as Err);
        setBadLine(l.id);
        return;
      }
      if (units > 0) sent.push({ soLineId: l.id, qty: units * 1000 });
    }
    if (sent.length === 0) {
      setError({ ok: false, error: 'no_lines' } as Err);
      return;
    }
    const missing = requiredMissing?.() ?? null;
    if (missing !== null) {
      setError({ ok: false, error: 'field_required', field: missing } as Err);
      return;
    }
    const unsaid = asksDayReason && reasons.shipDay.trim() === '' ? 'shipDay' : asksLotReason && reasons.shortDated.trim() === '' ? 'shortDated' : null;
    if (unsaid !== null) {
      setError({ ok: false, error: 'invalid_input', field: unsaid } as Err);
      return;
    }
    const shipping = parcelFields ? parcelInput(parcel) : {};
    if (shipping === 'invalid') {
      setError({ ok: false, error: 'invalid_input' } as Err);
      return;
    }
    setBusy(true);
    const refused = await onDeliver({ locationId, shippedOn, lines: sent, ...(invoice ? { invoice } : {}), ...(asksDayReason ? { oldShipDayReason: reasons.shipDay.trim() } : {}), ...(asksLotReason ? { shortDatedReason: reasons.shortDated.trim() } : {}), ...(Object.keys(shipping).length > 0 ? { shipping } : {}) });
    setBusy(false);
    if (refused === null) return;
    setError(refused);
    if ((refused.error === 'lot_required' || refused.error === 'serial_required') && lots?.length === 0) setReading((n) => n + 1);
    const position = (refused as { position?: unknown }).position;
    if (typeof position === 'number') setBadLine(sent[position - 1]?.soLineId ?? null);
  };

  /** The reason a rule asks for, right under the notice it belongs to. */
  const reasonField = (of: 'shipDay' | 'shortDated') => {
    const label = t(of === 'shipDay' ? 'so.deliver.reasonOldDay' : 'so.deliver.reasonShort');
    return (
      <Field label={label}>
        <input
          type="text"
          className="field"
          maxLength={REASON_LENGTH}
          required
          aria-label={label}
          aria-invalid={(error as { field?: unknown } | null)?.field === of ? true : undefined}
          value={reasons[of]}
          onChange={(e) => setReasons({ ...reasons, [of]: e.target.value })}
        />
      </Field>
    );
  };
  const notYet = locationId === '' ? t('so.why.location') : null;

  return (
    <Modal
      open
      onClose={onClose}
      title={`${t('so.action.deliver')} ${orderNumber}`}
      closeLabel={t('so.drawer.close')}
      footer={
        <>
          {withInvoice && (
            <DialogAct look="secondary" why={notYet} busy={busy || (notYet === null && lots === null)} onPress={() => void submit(true)}>
              {t('so.action.deliverAndInvoice')}
            </DialogAct>
          )}
          <DialogAct why={notYet} busy={busy || (notYet === null && lots === null)} onPress={() => void submit(false)}>
            {t('so.action.deliver')}
          </DialogAct>
        </>
      }
    >
      {error !== null && <ErrorBanner message={errorText(error)} />}
      <div className="so-deliver-form">
        <Field label={t('so.field.location')}>
          <Select
            value={locationId}
            onChange={(id) => {
              setError(null);
              setLocationId(id);
            }}
            options={[{ value: '', label: t('so.field.locationPick') }, ...locations.map((l) => ({ value: l.id, label: l.name }))]}
            ariaLabel={t('so.field.location')}
          />
        </Field>
        <Field label={t('dn.field.shippedOn')}>
          <DateField value={shippedOn} onChange={setShippedOn} max={today} ariaLabel={t('dn.field.shippedOn')} />
        </Field>
        {farBack && (
          <p role="status" className="so-deliver-old">
            <Status kind="warn" label={t('so.deliver.oldDay')} />
          </p>
        )}
        {asksDayReason && reasonField('shipDay')}
        <div className="so-deliver-lines" role="group" aria-label={t('so.field.lines')}>
          <span className="so-deliver-head">{t('so.field.item')}</span>
          <span className="so-deliver-head t-num">{t('so.field.open')}</span>
          <span className="so-deliver-head t-num">{t('so.field.qty')}</span>
          {lines.map((l) => (
            <div key={l.id} className="so-deliver-line">
              <span className="so-deliver-name">{l.name}</span>
              <span className="t-num">{toUnits(l.openQty)}</span>
              {lots?.some((x) => x.soLineId === l.id) ? (
                <LotRows
                  line={l}
                  lots={lots.find((x) => x.soLineId === l.id) as LotLine}
                  shipDay={shippedOn ?? today}
                  qty={lotQty}
                  bad={badLine === l.id}
                  reason={shortLine?.soLineId === l.id ? reasonField('shortDated') : null}
                  onChange={(key, value) => setLotQty((cur) => ({ ...cur, [key]: value }))}
                />
              ) : (
              <input
                type="number"
                min="0"
                max={toUnits(l.openQty)}
                step="1"
                className="field so-line-qty t-num"
                aria-label={`${t('so.field.qty')} ${l.name}`}
                aria-invalid={badLine === l.id ? true : undefined}
                value={qty[l.id] ?? ''}
                onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })}
              />
              )}
            </div>
          ))}
        </div>
        {parcelFields && <ParcelFields value={parcel} onChange={setParcel} />}
        {extra}
      </div>
    </Modal>
  );
}
