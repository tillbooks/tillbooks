/**
 * «Preis erfassen» (the owner's pick of 24.12.2026, «Form in the card»): what a supplier asks for this item, from a day on. A price is never changed: the next one is a row of
 * its own and holds from its day, so a wrong one is put right by recording the right one for the same day.
 * Fields that a setting switches on (end day, from a quantity, the supplier's own unit) stand only while it is on.
 */
import { useEffect, useRef, useState } from 'react';

import { useWorkspaceId } from '../../../../app/workspace';
import { DateField } from '../../../../components/DateField';
import { Field } from '../../../../components/Field';
import { Select } from '../../../../components/Select';
import { refusalText } from '../../../../components/states';
import { useT } from '../../../../i18n';
import { bookToday } from '../../../../lib/bookDay';
import { parseAmountMinor } from '../../../../lib/decimalInput';
import { parseStockQty } from '../../../../lib/stockInput';
import { useSetting } from '../../../../lib/useSetting';
import { CURRENCIES } from '../../model';
import { FormButtons } from '../parts/Form';
import { useWrite } from '../parts/ItemRoom';
import { lost, refused, useCall } from '../parts/useCall';
import type { Supplier } from './model';

/** A whole number a field may leave empty: undefined when empty, null when it is none. */
const whole = (raw: string, least: number): number | undefined | null => {
  if (raw.trim() === '') return undefined;
  const n = parseStockQty(raw);
  return n === null || n < least ? null : n;
};

const HOME = 'CHF';

interface Contact {
  id: string;
  name: string;
}

/** What was just stored: the supplier, and the row of the price. */
export interface Stored {
  supplierId: string;
  priceId: string;
}

export function AddPrice({ itemId, suppliers, unit, onClose, onStored }: { itemId: string; suppliers: readonly Supplier[]; unit: string; onClose: () => void; onStored: (what: Stored) => void }) {
  const t = useT();
  const call = useCall();
  const nameOf = (id: string) => contacts?.find((c) => c.id === id)?.name ?? '';
  const write = useWrite();
  const workspaceId = useWorkspaceId();
  const packsOn = useSetting(workspaceId, 'purchasing.purchase_units') === true;
  const breaksOn = useSetting(workspaceId, 'purchasing.price_breaks') === 'on';
  const endsOn = useSetting(workspaceId, 'purchasing.price_valid_to') === 'on';
  const [contacts, setContacts] = useState<Contact[] | null>(null);
  const [who, setWho] = useState('');
  const [price, setPrice] = useState('');
  const [currency, setCurrency] = useState(HOME);
  const [from, setFrom] = useState<string | null>(bookToday());
  const [to, setTo] = useState<string | null>(null);
  const [sku, setSku] = useState('');
  const [lead, setLead] = useState('');
  const [least, setLeast] = useState('');
  const [pack, setPack] = useState('');
  const [holds, setHolds] = useState('');
  const setError = write.setError;
  const form = useRef<HTMLFormElement>(null);
  // Whoever opened the form starts with the supplier; the field rests until the suppliers are there.
  const ready = contacts !== null;
  useEffect(() => {
    if (ready) form.current?.querySelector<HTMLElement>('[role=combobox]')?.focus({ preventScroll: true });
  }, [ready]);
  useEffect(() => {
    let live = true;
    void call('list_contacts', {}).then((res) => {
      if (!live) return;
      if (refused(res)) setError(res);
      else setContacts(((res.contacts as (Contact & { partyRole?: string; archived?: boolean })[] | undefined) ?? []).filter((c) => (c.partyRole === 'vendor' || c.partyRole === 'both') && c.archived !== true).map(({ id, name }) => ({ id, name })));
    });
    return () => {
      live = false;
    };
  }, [call, setError]);

  // What the person typed is theirs: a supplier never takes it away. The pack is one answer in two fields.
  const typed = useRef(new Set<'sku' | 'lead' | 'currency' | 'pack'>());
  const type = (what: 'sku' | 'lead' | 'pack', set: (raw: string) => void, other = '') => (raw: string) => {
    if (`${raw}${other}`.trim() === '') typed.current.delete(what);
    else typed.current.add(what);
    set(raw);
  };
  // What this supplier said last time stands there already: only the price is new. A supplier who said nothing yet starts
  // empty: what stood there was another supplier's, and a price is a row that stays.
  const choose = (id: string) => {
    if (id === who) return;
    setWho(id);
    const last = suppliers.find((s) => s.id === id)?.newest ?? null;
    const own = typed.current;
    if (!own.has('sku')) setSku(last?.sku ?? '');
    if (!own.has('lead')) setLead(typeof last?.leadDays === 'number' ? String(last.leadDays) : '');
    if (!own.has('currency')) setCurrency(last?.price.currency ?? HOME);
    if (own.has('pack')) return;
    setPack(last?.price.pack?.unit ?? '');
    setHolds(typeof last?.price.pack?.factor === 'number' ? String(last.price.pack.factor) : '');
  };

  const minor = parseAmountMinor(price);
  const days = whole(lead, 0);
  // A field that a setting switched off meanwhile holds nothing back.
  const qty = breaksOn ? whole(least, 1) : undefined;
  const factor = packsOn ? whole(holds, 2) : undefined;
  // While packs are off, none is sent: then none is named either, whatever the supplier's last price was for.
  const word = packsOn ? pack.trim() : '';
  // The smallest quantity counts what the price is for: with a roll, rolls.
  const counts = word === '' ? unit : word;
  // A pack is a word and a number, or neither: half of it would be a price for something nobody named.
  const packed = !packsOn || (word === '') === (holds.trim() === '');
  const late = endsOn && to !== null && from !== null && to < from;
  const input = {
    supplierContactId: who,
    itemId,
    priceRappen: minor,
    currency,
    validFrom: from,
    ...(sku.trim() === '' ? {} : { supplierSku: sku.trim() }),
    ...(days === undefined ? {} : { leadTimeDays: days }),
    ...(qty === undefined ? {} : { minQty: qty }),
    ...(!endsOn || to === null ? {} : { validTo: to }),
    ...(factor === undefined ? {} : { purchaseUnit: word, purchaseFactor: factor }),
  };
  const wrong = t('itemEinkauf.errors.whole');
  const missing = [who === '' ? t('itemEinkauf.col.supplier') : '', price.trim() === '' ? t('itemEinkauf.col.price') : '', from === null ? t('itemEinkauf.validFrom') : ''].filter((x) => x !== '');
  /** What the act still waits for; empty when it can go. */
  const why =
    missing.length > 0
      ? t('itemEinkauf.missing', { what: missing.join(', ') })
      : minor === null
        ? t('itemEinkauf.errors.price')
        : days === null || qty === null
          ? wrong
          : factor === null
            ? t('itemEinkauf.errors.holds')
          : !packed
            ? t('itemEinkauf.errors.pack')
            : late
              ? t('itemEinkauf.errors.late')
              : '';
  // Five columns: with one or two of the switched fields the second line is full, and the buttons take the next one.
  const more = (packsOn ? 2 : 0) + (breaksOn ? 1 : 0) + (endsOn ? 1 : 0);
  const currencies = CURRENCIES.includes(currency) ? CURRENCIES : [...CURRENCIES, currency];

  return (
    <form
      ref={form}
      className="ip-form ip-form--grid"
      aria-label={t('itemEinkauf.add')}
      onSubmit={(e) => {
        e.preventDefault();
        if (why !== '') return;
        void write
          .run({
            name: `${t('itemEinkauf.add')}, ${nameOf(who)}`,
            why: (refusal) => refusalText(t, refusal, { own: 'itemEinkauf.errors' }),
            // A price is a row that stays: after a lost answer the same one goes out under the same key, from whatever form.
            once: { scope: `price ${who}`, question: input },
            act: async ({ key, send }) => {
              const res = await send('supplier_price_upsert', { ...input, idempotencyKey: key });
              if (refused(res)) return { refused: lost(res) ? { ok: false, error: 'unsure' } : res };
              // Before the list is read again: a read lost after this must not say that nothing changed.
              onStored({ supplierId: who, priceId: String((res.price as { id?: unknown } | undefined)?.id ?? '') });
              // Its own row says that it is stored.
              return { done: null };
            },
          })
          .then((ended) => {
            if (ended === 'done') onClose();
          });
      }}
    >
      <Field label={t('itemEinkauf.col.supplier')} size="name">
        <Select value={who} onChange={choose} disabled={contacts === null} placeholder={t('itemEinkauf.pick')} options={(contacts ?? []).map((c) => ({ value: c.id, label: c.name }))} noActiveWhileEmpty />
      </Field>
      <Field label={counts === '' ? t('itemEinkauf.col.price') : t('itemEinkauf.col.priceFor', { unit: counts })} size="amount" error={price.trim() === '' || minor !== null ? undefined : t('itemEinkauf.errors.price')}>
        <input className="field t-num" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
      </Field>
      <Field label={t('itemEinkauf.currency')} size="code">
        <Select
          value={currency}
          onChange={(c) => {
            typed.current.add('currency');
            setCurrency(c);
          }}
          options={currencies.map((c) => ({ value: c, label: c }))}
        />
      </Field>
      <Field label={t('itemEinkauf.validFrom')} size="date">
        <DateField draft value={from} onChange={setFrom} />
      </Field>
      {packsOn ? (
        <>
          <Field label={t('itemEinkauf.pack')} size="code" error={packed ? undefined : t('itemEinkauf.errors.pack')}>
            <input className="field" value={pack} maxLength={40} onChange={(e) => type('pack', setPack, holds)(e.target.value)} />
          </Field>
          <Field label={t('itemEinkauf.holds', { unit })} size="code" error={factor === null ? t('itemEinkauf.errors.holds') : undefined}>
            <input className="field t-num" inputMode="numeric" value={holds} onChange={(e) => type('pack', setHolds, pack)(e.target.value)} />
          </Field>
        </>
      ) : null}
      {breaksOn ? (
        <Field label={counts === '' ? t('itemEinkauf.least') : `${t('itemEinkauf.least')} (${counts})`} size="code" error={qty === null ? wrong : undefined}>
          <input className="field t-num" inputMode="numeric" value={least} onChange={(e) => setLeast(e.target.value)} />
        </Field>
      ) : null}
      {endsOn ? (
        <Field label={t('itemEinkauf.until')} size="date" error={late ? t('itemEinkauf.errors.late') : undefined}>
          <DateField draft value={to} onChange={setTo} />
        </Field>
      ) : null}
      <Field label={t('itemEinkauf.leadDays')} size="code" error={days === null ? wrong : undefined}>
        <input className="field t-num" inputMode="numeric" value={lead} onChange={(e) => type('lead', setLead)(e.target.value)} />
      </Field>
      <Field label={t('itemEinkauf.col.sku')} size="short">
        <input className="field" value={sku} maxLength={64} onChange={(e) => type('sku', setSku)(e.target.value)} />
      </Field>
      <FormButtons act={t('itemEinkauf.record')} busy={write.busy} why={why} last={more === 1 || more === 2 ? 'below' : 'beside'} onClose={onClose} />
      {write.error === null ? null : (
        <p className="field-error ip-form__error" role="alert">
          {refusalText(t, write.error, { own: 'itemEinkauf.errors' })}
        </p>
      )}
    </form>
  );
}
