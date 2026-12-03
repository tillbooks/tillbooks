/**
 * ImportModal, US-C00.10 defect 7 (K2): the Studio import maps every column a file carries for a
 * `create_contact` field. Street, house number and country were dropped before; currency and terms
 * never reached the engine at all. Fixtures are synthetic by construction.
 */
import { describe, it, expect } from 'vitest';

import { parseCsv, toContactRows } from './ImportModal';

describe('ImportModal, the column mapping (US-C00.10)', () => {
  it('maps street, house number, country, currency and terms from German headers', () => {
    const rows = toContactRows(
      parseCsv(
        'name,rolle,art,strasse,hausnummer,plz,ort,land,Währung,zahlungsfrist,sprache\n' +
          'Kanzleibedarf Ostermann KG,vendor,company,Hafenstrasse,12a,20457,Hamburg,DE,eur,45,en',
      ),
    );
    expect(rows).toEqual([
      {
        partyRole: 'vendor',
        name: 'Kanzleibedarf Ostermann KG',
        kind: 'company',
        address: { street: 'Hafenstrasse', houseNo: '12a', zip: '20457', city: 'Hamburg', country: 'DE' },
        defaultCurrency: 'EUR',
        paymentTermsDays: 45,
        lang: 'en',
      },
    ]);
  });

  it('maps the English headers too, and tag cells as lists', () => {
    const rows = toContactRows(
      parseCsv(
        'name,partyrole,street,houseno,zip,city,country,currency,terms,roles,segments\n' +
          'Papeterie Lindenhof GmbH,customer,Lindenhof,3,8001,Zürich,CH,CHF,30,Einkauf; Buchhaltung,Gastro',
      ),
    );
    expect(rows[0]).toMatchObject({
      partyRole: 'customer',
      address: { street: 'Lindenhof', houseNo: '3', zip: '8001', city: 'Zürich', country: 'CH' },
      defaultCurrency: 'CHF',
      paymentTermsDays: 30,
      roles: ['Einkauf', 'Buchhaltung'],
      segments: ['Gastro'],
    });
  });

  it('sends terms that are not a whole number as typed, so the engine names the row and field', () => {
    const rows = toContactRows(parseCsv('name,zahlungsfrist\nSofort AG,30 Tage'));
    expect(rows[0]?.paymentTermsDays).toBe('30 Tage');
  });

  it('sends no address and no money field when the file has none', () => {
    const rows = toContactRows(parseCsv('name,email\nZweite GmbH,c@d.ch'));
    expect(rows[0]).toEqual({ partyRole: 'customer', name: 'Zweite GmbH', email: 'c@d.ch' });
  });
});
