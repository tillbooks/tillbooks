/**
 * D286 point 4 (his-collective, rd-xml, 17.12.2026): the AbaConnect reader reads collective bookings with every
 * position, every task of a file, the declared encoding, CDATA and character references, self-closing fields and
 * repeated fields, and never reads a record marked for deletion as data. SYNTHETIC fixtures only, invented from
 * scratch (`adapters/fixtures/index.ts`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSource, isParseFailure } from '../../dist/core/migration/index.js';
import { ABACUS_BOOKINGS_XML } from '../../dist/core/migration/adapters/fixtures/index.js';

const enc = (s) => new TextEncoder().encode(s);

test('his-collective: a collective entry arrives as one row per position, each carrying the collective part', () => {
  const r = parseSource('abacus_abaconnect', enc(ABACUS_BOOKINGS_XML));
  assert.ok(!isParseFailure(r));
  // 2 positions + 1 position (task 1) + 1 position (task 2); the deleted entry is not a row.
  assert.equal(r.rows.length, 4);
  const [first, second] = r.rows;
  assert.equal(first['CollectiveInformation.Account'], '1020');
  assert.equal(first['CollectiveInformation.Amount'], '1500.00');
  assert.equal(first['SingleInformation.Account'], '6000');
  assert.equal(first['SingleInformation.AmountData.Amount'], '1200.00');
  assert.equal(second['CollectiveInformation.Text1'], 'Sammelbuchung Übungsmiete März');
  assert.equal(second['SingleInformation.Account'], '6030');
  assert.equal(second['SingleInformation.AmountData.Amount'], '300.00');
  // The positions sum to the collective total.
  const positions = r.rows.slice(0, 2).reduce((n, row) => n + Number(row['SingleInformation.AmountData.Amount']), 0);
  assert.equal(positions, Number(first['CollectiveInformation.Amount']));
  assert.ok(r.headers.includes('SingleInformation.AmountData.Amount'));
});

test('rd-xml: every task is read, and a TaskCount that disagrees is named', () => {
  const r = parseSource('abacus_abaconnect', enc(ABACUS_BOOKINGS_XML));
  assert.equal(r.rows[3]['CollectiveInformation.Text1'], 'Zweiter Teil');
  assert.ok(r.warnings.includes('abaconnect: 2 tasks read'));
  const lying = parseSource('abacus_abaconnect', enc(ABACUS_BOOKINGS_XML.replace('<TaskCount>2</TaskCount>', '<TaskCount>1</TaskCount>')));
  assert.ok(lying.warnings.some((w) => w.includes('TaskCount says 1')));
});

test('rd-xml: CDATA and character references decode; a self-closing field is an empty column and swallows nothing', () => {
  const r = parseSource('abacus_abaconnect', enc(ABACUS_BOOKINGS_XML));
  const row = r.rows[2];
  assert.equal(row['CollectiveInformation.Text1'], 'Muster & Co. <Rechnung 17>');
  assert.equal(row['CollectiveInformation.Text2'], 'Zahlung über älteres Konto');
  assert.equal(row['CollectiveInformation.CostCentre'], '');
  assert.equal(row['SingleInformation.Account'], '3400', 'the field after the self-closing one is still read');
});

test('rd-xml: a record marked for deletion is never data, and the reader says so', () => {
  const r = parseSource('abacus_abaconnect', enc(ABACUS_BOOKINGS_XML));
  assert.ok(!r.rows.some((row) => row['CollectiveInformation.Amount'] === '99.00'));
  assert.ok(r.warnings.includes('abaconnect: 1 record(s) marked for deletion left out'));
  const part = ABACUS_BOOKINGS_XML.replace('<SingleInformation mode="SAVE">\n          <Account>6030</Account>', '<SingleInformation mode="delete">\n          <Account>6030</Account>');
  const r2 = parseSource('abacus_abaconnect', enc(part));
  assert.equal(r2.rows.length, 3, 'a deleted position is left out too, in any letter case');
  assert.ok(r2.warnings.includes('abaconnect: 1 position(s) marked for deletion left out'));
});

test('rd-xml: the declared encoding is honoured (ISO-8859-1), UTF-8 stays the default', () => {
  const latin = `<?xml version="1.0" encoding="ISO-8859-1"?><AbaConnectContainer><Task><Transaction><Address mode="SAVE"><City>Zürich</City><LastName>Müller</LastName></Address></Transaction></Task></AbaConnectContainer>`;
  const bytes = Uint8Array.from([...latin].map((c) => c.charCodeAt(0)));
  const r = parseSource('abacus_abaconnect', bytes);
  assert.ok(!isParseFailure(r));
  assert.deepEqual(r.rows[0], { City: 'Zürich', LastName: 'Müller' });
  const utf8 = parseSource('abacus_abaconnect', enc(latin.replace('ISO-8859-1', 'UTF-8')));
  assert.equal(utf8.rows[0].City, 'Zürich');
  const unknown = parseSource('abacus_abaconnect', enc(latin.replace('ISO-8859-1', 'X-NOT-A-CHARSET')));
  assert.ok(unknown.warnings.some((w) => w.includes('X-NOT-A-CHARSET')));
});

test('rd-xml: a repeated leaf keeps every value; a broken file is unparseable, never a silent empty', () => {
  const rep = `<AbaConnectContainer><Task><Transaction><Address mode="SAVE"><Phone>044 000 00 01</Phone><Phone>044 000 00 02</Phone></Address></Transaction></Task></AbaConnectContainer>`;
  const r = parseSource('abacus_abaconnect', enc(rep));
  assert.deepEqual(r.rows[0], { Phone: '044 000 00 01', 'Phone[2]': '044 000 00 02' });
  const broken = parseSource('abacus_abaconnect', enc('<AbaConnectContainer><Task><Transaction><Address mode="SAVE"><City>Bern</Address></Transaction></Task></AbaConnectContainer>'));
  assert.ok(isParseFailure(broken));
  assert.equal(broken.reason, 'malformed_xml');
});

// --- critic r1 -----------------------------------------------------------------------------------

const envelope = (entry) =>
  `<?xml version="1.0" encoding="UTF-8"?><AbaConnectContainer><Task><Parameter><Application>FIBU</Application></Parameter><Transaction>${entry}</Transaction></Task></AbaConnectContainer>`;

test('rd-xml: a DELETE header or a lone DELETE position deletes its record; a DELETE inside a position deletes the position', () => {
  const loneDeleted = parseSource(
    'abacus_abaconnect',
    enc(envelope('<Entry mode="SAVE"><CollectiveInformation mode="SAVE"><Account>1020</Account><Amount>100.00</Amount></CollectiveInformation><SingleInformation mode="DELETE"><Account>6000</Account><Amount>100.00</Amount></SingleInformation></Entry>')),
  );
  assert.equal(loneDeleted.rows.length, 0, 'a lone deleted position is never data');
  assert.ok(loneDeleted.warnings.some((w) => w.includes('1 record(s) marked for deletion')));

  const headerDeleted = parseSource(
    'abacus_abaconnect',
    enc(envelope('<Entry mode="SAVE"><CollectiveInformation mode="DELETE"><Account>1020</Account><Amount>300.00</Amount></CollectiveInformation><SingleInformation mode="SAVE"><Account>6000</Account></SingleInformation><SingleInformation mode="SAVE"><Account>6030</Account></SingleInformation></Entry>')),
  );
  assert.equal(headerDeleted.rows.length, 0, 'positions never carry a deleted header');

  const nested = parseSource(
    'abacus_abaconnect',
    enc(envelope('<Entry><CollectiveInformation><Account>1020</Account></CollectiveInformation><SingleInformation><Account>6000</Account><AmountData mode="DELETE"><Amount>1.00</Amount></AmountData></SingleInformation><SingleInformation><Account>6030</Account><AmountData><Amount>2.00</Amount></AmountData></SingleInformation></Entry>')),
  );
  assert.deepEqual(nested.rows.map((r) => r['SingleInformation.Account']), ['6030']);
});

test('rd-xml: a file without TaskCount raises no TaskCount warning', () => {
  const r = parseSource('abacus_abaconnect', enc(envelope('<Entry><CollectiveInformation><Account>1020</Account></CollectiveInformation></Entry>')));
  assert.equal(r.rows.length, 1);
  assert.ok(!r.warnings.some((w) => w.includes('TaskCount')), JSON.stringify(r.warnings));
});
