/**
 * What the page needs of the book beside the document: customers, VAT codes, articles, the company's own address and
 * account, and what follows from them (the usual VAT code of a customer, whether a payment part is possible). Read
 * once per page; a value a person adds here (a new customer, an IBAN) is mirrored at once.
 */
import { useCallback, useEffect, useMemo, useState, useRef } from 'react';

import { currencyAccountFor, type CurrencyAccountCandidate } from '../../../../../src/core/sales/currencyAccount.js';
import { PAYMENT_PART_SETTING } from '../IssueDialog';
import { bookToday } from '../../../lib/bookDay';
import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import type { VatCode } from '../../Vat/types';
import { mappedAccountProblem, type MappedAccountProblem } from '../currency';
import { qrReadiness, type ContactAddress, type CreditorView, type InvoiceContact, type QrReadiness } from '../invoice';
import type { PickerItem } from '../ItemPicker';
import type { QrFixCall } from '../QrCompletion';

export interface Book {
  ready: boolean;
  contacts: InvoiceContact[];
  addContact: (c: InvoiceContact) => void;
  taxCodes: VatCode[];
  /** Null while unknown or not readable: the last line then takes free text only. */
  items: PickerItem[] | null;
  reloadItems: () => Promise<PickerItem[] | null>;
  baseCurrency: string;
  companyName: string | null;
  creditor: CreditorView | null;
  /** The company's own payment terms; undefined while unread. */
  termsDays: number | null | undefined;
  /** How the company counts them (A00 §12); undefined for plain days. */
  termsRule: string | undefined;
  ibanFor: (currency: string) => { iban: string | null; problem: MappedAccountProblem | null };
  readiness: (contact: InvoiceContact | undefined, currency: string) => QrReadiness;
  usualCode: (contactId: string | null) => Promise<string>;
  /** The company's own VAT number; null: none on file, undefined: unread. */
  vatNumber: string | null | undefined;
  saveVatNumber: (vatNumber: string, stored?: () => void, taken?: () => boolean) => Promise<Err | null>;
  /**
   * The customer as stored now: someone may have corrected them since the page was opened, or made them. `take` is asked
   * when the answer is there; true: their postal address is another one than the page knew.
   */
  rereadContact: (contactId: string, take: () => boolean) => Promise<boolean>;
  /**
   * Run what the missing payment part needs through the verbs that own it; the first refusal stops. `over`: the customer's
   * address the typed one was typed over, when the page has read another one since.
   */
  fixQr: (calls: QrFixCall[], stored?: (call: QrFixCall) => void, taken?: () => boolean, over?: unknown) => Promise<Err | null>;
  /** The company issues an invoice without a payment part. */
  mayLeave: boolean;
}

/** The company's own default sale code: the active output code at the highest rate; '' when there is none. */
export function workspaceDefaultTaxCode(codes: readonly VatCode[]): string {
  let best: VatCode | null = null;
  for (const c of codes) {
    if (!c.active || c.kind !== 'output') continue;
    if (best === null || c.rateBp > best.rateBp) best = c;
  }
  return best?.code ?? '';
}

/** The company got another VAT number while this page was open. */
export const VAT_NUMBER_THERE = 'vat_number_there';
/** So did its account, or an address the press would have replaced. */
export const IBAN_THERE = 'iban_there';
export const ADDRESS_THERE = 'address_there';
/** One address in both spellings TILL keeps (the company's, a customer's), so that two can be compared. */
const addressKey = (a: unknown): string => {
  const x = (a ?? {}) as Record<string, unknown>;
  return [x.street, x.buildingNo ?? x.houseNo, x.zip, x.town ?? x.city, x.country].map((v) => (typeof v === 'string' ? v.trim() : '')).join('\n');
};
const NO_ADDRESS = addressKey(null);
const ibanKey = (iban: unknown): string => (typeof iban === 'string' ? iban.replace(/\s+/g, '').toUpperCase() : '');

export function useBook(workspaceId: string): Book {
  const client = useClient();
  const [ready, setReady] = useState(false);
  const [contacts, setContacts] = useState<InvoiceContact[]>([]);
  const [taxCodes, setTaxCodes] = useState<VatCode[]>([]);
  const [items, setItems] = useState<PickerItem[] | null>(null);
  const [baseCurrency, setBaseCurrency] = useState('CHF');
  const [companyName, setCompanyName] = useState<string | null>(null);
  const [creditor, setCreditor] = useState<CreditorView | null>(null);
  const [iban, setIban] = useState<string | null>(null);
  const [vatNumber, setVatNumber] = useState<string | null | undefined>(undefined);
  const [termsDays, setTermsDays] = useState<number | null | undefined>(undefined);
  const [termsRule, setTermsRule] = useState<string | undefined>(undefined);
  const [mapped, setMapped] = useState<Record<string, { iban: string; problem: MappedAccountProblem | null }>>({});
  const [accounts, setAccounts] = useState<CurrencyAccountCandidate[]>([]);
  const [mayLeave, setMayLeave] = useState(false);
  const [fallback, setFallback] = useState<unknown>('use');

  const seen = useRef({ contacts, creditor, iban, companyName });
  seen.current = { contacts, creditor, iban, companyName };
  /** How often this page stored a customer's address. */
  const writes = useRef(0);
  /** The readings of a customer under way: an older one never comes after a newer. */
  const reads = useRef({ asked: 0, taken: 0 });

  const reloadItems = useCallback(async () => {
    const { body } = await client.call('list_items', { workspaceId });
    const list = isErr(body) ? null : ((body.items as PickerItem[]) ?? []);
    setItems(list);
    return list;
  }, [client, workspaceId]);

  useEffect(() => {
    let live = true;
    const read = async (verb: string, input: Record<string, unknown>, take: (body: Record<string, unknown>) => void | Promise<void>) => {
      const { body } = await client.call(verb, { workspaceId, ...input });
      if (live && !isErr(body)) await take(body);
    };
    void Promise.all([
      read('list_contacts', {}, (b) => setContacts((b.contacts as InvoiceContact[]) ?? [])),
      read('vat_codes', {}, (b) => setTaxCodes((b.taxCodes as VatCode[]) ?? [])),
      reloadItems(),
      read('get_company_profile', {}, (b) => {
        const p = (b.profile ?? {}) as { creditorIban?: string | null; baseCurrency?: string | null; creditorName?: string | null; creditorAddress?: unknown; name?: string | null; mwstNo?: string | null; defaultPaymentTermsDays?: number | null; defaultPaymentTermsRule?: string };
        setIban((p.creditorIban ?? '').trim() === '' ? null : (p.creditorIban as string));
        setCreditor({ name: p.creditorName ?? null, address: p.creditorAddress ?? null });
        setCompanyName(p.name ?? null);
        setVatNumber((p.mwstNo ?? '') === '' ? null : (p.mwstNo as string));
        setTermsRule(p.defaultPaymentTermsRule);
        setTermsDays(typeof p.defaultPaymentTermsDays === 'number' ? p.defaultPaymentTermsDays : null);
        if ((p.baseCurrency ?? '') !== '') setBaseCurrency(p.baseCurrency as string);
      }),
      // The account the company names for a currency (CHF=<id>,EUR=<id>); the issue refuses one it cannot use.
      read('settings_get', { key: 'invoices.bank_account_by_currency' }, async (b) => {
        const value = (b.setting as { value?: unknown } | undefined)?.value;
        const out: Record<string, { iban: string; problem: MappedAccountProblem | null }> = {};
        for (const pair of typeof value === 'string' ? value.split(',') : []) {
          const [cur, accountId] = pair.trim().split('=');
          if (cur === undefined || accountId === undefined) continue;
          await read('get_bank_account', { bankAccountId: accountId.trim() }, (a) => {
            const account = a.bankAccount as { iban?: string; currency?: string; archived?: boolean } | undefined;
            const key = cur.trim().toUpperCase();
            if (typeof account?.iban === 'string') out[key] = { iban: account.iban, problem: mappedAccountProblem({ iban: account.iban, currency: account.currency, archived: account.archived }, key) };
          });
        }
        if (live) setMapped(out);
      }),
      read('list_bank_accounts', {}, (b) => {
        const rows = (b.bankAccounts as Record<string, unknown>[] | undefined) ?? [];
        setAccounts(
          rows
            .filter((r) => typeof r.id === 'string' && typeof r.iban === 'string' && typeof r.currency === 'string')
            .map((r) => ({ id: r.id as string, iban: r.iban as string, currency: r.currency as string, archived: r.archived === true, isQrIban: r.isQrIban === true })),
        );
      }),
      read('settings_get', { key: PAYMENT_PART_SETTING }, (b) => setMayLeave((b.setting as { value?: unknown } | undefined)?.value === 'allow')),
      read('settings_get', { key: 'invoices.currency_account_fallback' }, (b) => setFallback((b.setting as { value?: unknown } | undefined)?.value ?? 'use')),
    ]).then(() => {
      if (live) setReady(true);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, reloadItems]);

  const ibanFor = useCallback(
    (currency: string) => ({
      iban:
        mapped[currency]?.iban ??
        currencyAccountFor({ profileIban: iban, currency, issueDate: bookToday(), accounts, fallback })?.iban ??
        iban,
      problem: mapped[currency]?.problem ?? null,
    }),
    [mapped, iban, accounts, fallback],
  );

  const readiness = useCallback(
    (contact: InvoiceContact | undefined, currency: string) => {
      const own = ibanFor(currency);
      return qrReadiness({ contact, iban: own.iban, currency, issueDate: bookToday(), creditor, mappedProblem: own.problem });
    },
    [ibanFor, creditor],
  );

  /** The code on the customer's newest invoice, else the company's; '' without VAT codes. */
  const usualCode = useCallback(
    async (contactId: string | null): Promise<string> => {
      const own = workspaceDefaultTaxCode(taxCodes);
      if (contactId === null || contactId === '') return own;
      const listed = await client.call('list_documents', { workspaceId, contactId, type: 'invoice' });
      if (isErr(listed.body)) return own;
      const newest = ((listed.body.documents as { id: string; status: string }[] | undefined) ?? []).find((d) => d.status !== 'draft' && d.status !== 'cancelled');
      if (newest === undefined) return own;
      const read = await client.call('get_document', { workspaceId, documentId: newest.id });
      if (isErr(read.body)) return own;
      const code = ((read.body as { lines?: { taxCode: string | null }[] }).lines ?? []).find((l) => (l.taxCode ?? '') !== '')?.taxCode ?? '';
      return code !== '' && taxCodes.some((c) => c.code === code && c.active) ? code : own;
    },
    [client, workspaceId, taxCodes],
  );

  /** `stored` is told of each part the moment it is stored, before the page knows it: a later one may still be refused. */
  const fixQr = useCallback(
    async (calls: QrFixCall[], stored?: (call: QrFixCall) => void, taken?: () => boolean, over?: unknown): Promise<Err | null> => {
      for (const call of calls) {
        let what: Record<string, unknown> = { ...call.input };
        // What was read when the page opened may be old: what somebody stored since then is shown, not replaced from here.
        if (call.action === 'set_creditor_profile') {
          const input = call.input as { iban?: unknown; address?: unknown; creditorName?: unknown };
          const now = await client.call('get_company_profile', { workspaceId });
          if (isErr(now.body)) return now.body;
          const there = (now.body.profile ?? {}) as { creditorIban?: string | null; creditorName?: string | null; creditorAddress?: unknown; addressVersion?: string };
          if (input.iban !== undefined && ibanKey(there.creditorIban) !== '' && ![ibanKey(seen.current.iban), ibanKey(input.iban)].includes(ibanKey(there.creditorIban))) {
            setIban(there.creditorIban as string);
            return { ok: false, error: IBAN_THERE, iban: there.creditorIban } as Err;
          }
          if (input.address !== undefined && ![NO_ADDRESS, addressKey(seen.current.creditor?.address), addressKey(input.address)].includes(addressKey(there.creditorAddress))) {
            setCreditor({ name: there.creditorName ?? null, address: there.creditorAddress });
            return { ok: false, error: ADDRESS_THERE } as Err;
          }
          // Another one stored between this reading and the write is refused by the engine.
          if (input.address !== undefined && there.addressVersion !== undefined) what = { ...what, seen: there.addressVersion };
          // The name goes with the address. Changed elsewhere and not here, it stays as it is there.
          const [named, knew] = [(there.creditorName ?? '').trim(), (seen.current.creditor?.name ?? '').trim()];
          if (typeof input.creditorName === 'string' && named !== '' && named !== knew && named !== input.creditorName) {
            if (input.creditorName !== (knew === '' ? (seen.current.companyName ?? '').trim() : knew)) {
              setCreditor({ name: named, address: there.creditorAddress });
              return { ok: false, error: ADDRESS_THERE } as Err;
            }
            what = { ...what, creditorName: named };
          }
        } else {
          const input = call.input as { contactId: string; patch: { address: ContactAddress } };
          const now = await client.call('get_contact', { workspaceId, contactId: input.contactId });
          if (isErr(now.body)) return now.body;
          const there = (now.body.contact as InvoiceContact | undefined)?.address ?? null;
          const known = over !== undefined ? over : seen.current.contacts.find((c) => c.id === input.contactId)?.address;
          if (![NO_ADDRESS, addressKey(known), addressKey(input.patch.address)].includes(addressKey(there))) {
            setContacts((prev) => prev.map((c) => (c.id === input.contactId ? { ...c, address: there } : c)));
            return { ok: false, error: ADDRESS_THERE, contactId: input.contactId } as Err;
          }
        }
        // Taken back meanwhile: what is stored stays stored, the rest is not sent.
        if (taken?.() === true) return null;
        const { body } = await client.call(call.action, { workspaceId, ...what });
        if (isErr(body) && body.error === 'address_changed_since') {
          const { address } = body.current as { address: unknown };
          setCreditor((prev) => ({ name: prev?.name ?? null, address }));
          return { ok: false, error: ADDRESS_THERE } as Err;
        }
        if (isErr(body)) return body;
        stored?.(call);
        if (call.action === 'set_creditor_profile') {
          const input = what as { iban?: unknown; creditorName?: unknown; address?: unknown };
          if (typeof input.iban === 'string') setIban(input.iban);
          if (input.address !== undefined) setCreditor((prev) => ({ name: typeof input.creditorName === 'string' ? input.creditorName : (prev?.name ?? null), address: input.address }));
        } else {
          const input = call.input as { contactId: string; patch: { address: ContactAddress } };
          writes.current += 1;
          setContacts((prev) => prev.map((c) => (c.id === input.contactId ? { ...c, address: input.patch.address } : c)));
        }
      }
      return null;
    },
    [client, workspaceId],
  );

  const saveVatNumber = useCallback(
    async (mwstNo: string, stored?: () => void, taken?: () => boolean): Promise<Err | null> => {
      // The company was read when the page opened: a number somebody stored since then is not replaced from here.
      const now = await client.call('get_company_profile', { workspaceId });
      if (isErr(now.body)) return now.body;
      const there = ((now.body.profile as { mwstNo?: string | null } | undefined)?.mwstNo ?? '').trim();
      if (there !== '' && there !== mwstNo) {
        setVatNumber(there);
        return { ok: false, error: VAT_NUMBER_THERE, vatNumber: there } as Err;
      }
      if (taken?.() === true) return null;
      const { body } = await client.call('update_company_profile', { workspaceId, mwstNo });
      if (isErr(body)) return body;
      stored?.();
      setVatNumber(mwstNo);
      return null;
    },
    [client, workspaceId],
  );

  const rereadContact = useCallback(
    async (contactId: string, take: () => boolean): Promise<boolean> => {
      const asked = writes.current;
      const mine = ++reads.current.asked;
      const { body } = await client.call('get_contact', { workspaceId, contactId });
      const now = isErr(body) ? undefined : (body.contact as InvoiceContact | undefined);
      // Read before something was stored from here: that is newer than this answer.
      if (now?.id !== contactId || asked !== writes.current || mine < reads.current.taken || !take()) return false;
      reads.current.taken = mine;
      const known = seen.current.contacts.find((c) => c.id === contactId);
      setContacts((prev) => (prev.some((c) => c.id === contactId) ? prev.map((c) => (c.id === contactId ? { ...c, ...now } : c)) : [...prev, now]));
      return addressKey(known?.address) !== addressKey(now.address);
    },
    [client, workspaceId],
  );

  const addContact = useCallback((c: InvoiceContact) => setContacts((prev) => (prev.some((x) => x.id === c.id) ? prev : [...prev, c])), []);

  return useMemo(
    () => ({ ready, contacts, addContact, rereadContact, taxCodes, items, reloadItems, baseCurrency, companyName, creditor, termsDays, termsRule, ibanFor, readiness, usualCode, fixQr, vatNumber, saveVatNumber, mayLeave }),
    [ready, contacts, addContact, rereadContact, taxCodes, items, reloadItems, baseCurrency, companyName, creditor, termsDays, termsRule, ibanFor, readiness, usualCode, fixQr, vatNumber, saveVatNumber, mayLeave],
  );
}
