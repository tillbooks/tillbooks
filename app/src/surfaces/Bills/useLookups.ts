/**
 * Area 07, round 2: the pickers the credit note, the Anzahlung and the reports share, read once per
 * workspace: the suppliers (vendor role), the accounts, the bank ledger accounts a refund or an
 * Anzahlung moves, and the input-side MWST codes. Each list offers only what the engine accepts, so a
 * refusal the control could have prevented is never produced here.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { bankLedgerIdsOf } from '../Journal/composerPayload';
import { expenseAccounts, purchaseTaxCodes, type TaxCodeOption } from './model';

export interface LookupAccount {
  id: string;
  number: string;
  name: string;
}

export interface Lookups {
  vendors: { id: string; name: string }[];
  expenseAccounts: LookupAccount[];
  /** The ledger accounts of the Bankkonten (else the 10xx liquid funds): where a refund lands. */
  bankLedgers: LookupAccount[];
  taxCodes: TaxCodeOption[];
  baseCurrency: string;
  /** The other currencies this company's bank accounts and suppliers use, in order; none in a book that has no other. */
  otherCurrencies: string[];
}

const EMPTY: Lookups = { vendors: [], expenseAccounts: [], bankLedgers: [], taxCodes: [], baseCurrency: 'CHF', otherCurrencies: [] };

export function useLookups(workspaceId: string | null): { lookups: Lookups; ready: boolean } {
  const client = useClient();
  const [state, setState] = useState<{ workspaceId: string; lookups: Lookups } | null>(null);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void Promise.all([
      client.call('list_contacts', { workspaceId }),
      client.call('list_accounts', { workspaceId }),
      client.call('vat_codes', { workspaceId }),
      client.call('list_bank_accounts', { workspaceId }),
      client.call('get_company_profile', { workspaceId }),
    ]).then(([contacts, accounts, codes, banks, profile]) => {
      if (!live) return;
      const rawContacts = isErr(contacts.body) ? [] : (contacts.body as { contacts?: unknown }).contacts;
      const rawAccounts = isErr(accounts.body) ? [] : (accounts.body as { accounts?: unknown }).accounts;
      const rawCodes = isErr(codes.body) ? [] : (codes.body as { taxCodes?: unknown }).taxCodes;
      const rawProfile = isErr(profile.body) ? undefined : (profile.body as { profile?: { baseCurrency?: unknown } }).profile;
      const chart = (Array.isArray(rawAccounts) ? rawAccounts : [])
        .map((a) => a as { id?: unknown; number?: unknown; name?: unknown; type?: unknown; archived?: unknown })
        .filter((a) => a.archived !== true)
        .map((a) => ({
          id: String(a.id ?? ''),
          number: String(a.number ?? ''),
          name: String(a.name ?? ''),
          type: String(a.type ?? ''),
          vatCodeDefault: null,
          costCenterAllowed: false,
        }))
        .filter((a) => a.id !== '');
      const ledgerIds = isErr(banks.body) ? new Set<string>() : bankLedgerIdsOf(banks.body);
      const banksOfChart = chart.filter((a) => ledgerIds.has(a.id));
      const bankLedgers = (banksOfChart.length > 0 ? banksOfChart : chart.filter((a) => a.type === 'asset' && a.number.startsWith('10'))).map(
        ({ id, number, name }) => ({ id, number, name }),
      );
      const baseCurrency = typeof rawProfile?.baseCurrency === 'string' && rawProfile.baseCurrency !== '' ? rawProfile.baseCurrency : 'CHF';
      const rawBanks = isErr(banks.body) ? [] : (banks.body as { bankAccounts?: unknown }).bankAccounts;
      const used = [
        ...(Array.isArray(rawBanks) ? rawBanks : []).map((b) => (b as { currency?: unknown }).currency),
        ...(Array.isArray(rawContacts) ? rawContacts : []).map((c) => (c as { defaultCurrency?: unknown }).defaultCurrency),
      ].filter((c): c is string => typeof c === 'string' && c !== '' && c !== baseCurrency);
      setState({
        workspaceId,
        lookups: {
          vendors: (Array.isArray(rawContacts) ? rawContacts : [])
            .map((c) => c as { id?: unknown; name?: unknown; partyRole?: unknown })
            .filter((c) => c.partyRole === 'vendor' || c.partyRole === 'both')
            .map((c) => ({ id: String(c.id ?? ''), name: String(c.name ?? '') }))
            .filter((c) => c.id !== '')
            .sort((a, b) => a.name.localeCompare(b.name, 'de-CH')),
          expenseAccounts: expenseAccounts(chart).map(({ id, number, name }) => ({ id, number, name })),
          bankLedgers,
          taxCodes: purchaseTaxCodes(
            (Array.isArray(rawCodes) ? rawCodes : [])
              .map((c) => c as { code?: unknown; kind?: unknown; label?: unknown })
              .map((c) => ({ code: String(c.code ?? ''), kind: String(c.kind ?? ''), label: String(c.label ?? c.code ?? '') }))
              .filter((c) => c.code !== ''),
          ),
          baseCurrency,
          otherCurrencies: [...new Set(used)].sort(),
        },
      });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const ready = state !== null && state.workspaceId === workspaceId;
  return { lookups: ready ? state.lookups : EMPTY, ready };
}
