// @ts-check
/**
 * One address per thing (FLOWS-2312, cause B): a link that knows its booking, contact, document, item, supplier
 * invoice, payment, run or order opens THAT, never the list the person would then have to search.
 *
 * Two rules over the Studio's source:
 *   1. the address of a thing is written in `app/src/lib/addresses.ts` and nowhere else;
 *   2. a bare link to one of those lists stands only where no single thing is known, each with its reason below.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'app', 'src');
const BUILDER = 'lib/addresses.ts';

const THING =
  /[`'"]\/(?:journal\?[^`'"]*\b(?:entry|entryId|account)=|contacts\?[^`'"]*\b(?:contact|focus)=|bills\?[^`'"]*\bbill=|documents\/(?:\$\{[^}]*\}(?!\/)|['"]\s*\+)|items\/(?:\$\{|['"]\s*\+)|payments\?[^`'"]*\bpayment=|payments\/new\?allocate=|creditor-payments\?[^`'"]*\b(?:run|pick)=|purchasing\?[^`'"]*\bpo=|dunning\?[^`'"]*\brunId=)/;
const BARE = /(?:\bto=|\bhref=|\bto:|\bhref:|\bnavigate\()\s*\{?\s*(['"`])\/(?:journal|contacts|bills|payments|creditor-payments)\1/;

/** The bank page and the bank accounts are another session's files: their three links are on its list. */
const CLOSED = new Set(['surfaces/Bank/DetailsPanel.tsx', 'surfaces/Bank/errors.ts', 'surfaces/BankAccounts/BankAccounts.tsx']);

/** file -> how many bare links it holds, and why no single thing is known there. */
const LISTS = /** @type {Record<string, [number, string]>} */ ({
  'components/KreditorenNav.tsx': [2, 'the tabs of Kreditoren'],
  'components/RefundOver.tsx': [1, 'the missing money was found nowhere: all payments'],
  'surfaces/Bills/BillEditor.tsx': [1, 'no supplier exists yet'],
  'surfaces/CreditorPayments/CreditorPayments.tsx': [2, 'nothing is to pay: all supplier invoices'],
  'surfaces/Documents/DocumentEditor.tsx': [1, 'no customer exists yet'],
  'surfaces/Documents/page/CustomerPicker.tsx': [1, 'no customer exists yet'],
  'surfaces/Payments/PaymentsNew.tsx': [2, 'the form closes onto its own list'],
  'surfaces/Projects/ProjectEditor.tsx': [1, 'no customer exists yet'],
  'surfaces/ThreeWayMatch/ThreeWayMatch.tsx': [1, 'nothing is matched yet: the supplier invoices'],
  'surfaces/Uebersicht/widgets.tsx': [2, 'the open supplier invoices: all of them, or none yet'],
});

/** @param {string} dir @returns {string[]} */
function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$|testKit|^walk\.tsx$/.test(e.name) ? [path] : [];
  });
}

/** @param {string} text */
const code = (text) => text.split('\n').filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line));
const FILES = sources(APP).map((path) => ({ file: relative(APP, path).split(sep).join('/'), lines: code(readFileSync(path, 'utf8')) }));

test('the address of a thing is written in one place', () => {
  const found = FILES.filter((f) => f.file !== BUILDER && !CLOSED.has(f.file)).flatMap((f) => f.lines.filter((l) => THING.test(l)).map((l) => `${f.file}: ${l.trim()}`));
  assert.deepEqual(found, [], `take the address from app/src/${BUILDER}`);
});

test('a bare link to a list stands only where no single thing is known', () => {
  const found = /** @type {Record<string, number>} */ ({});
  for (const f of FILES) {
    const n = f.lines.filter((l) => BARE.test(l)).length;
    if (n > 0 && !CLOSED.has(f.file)) found[f.file] = n;
  }
  assert.deepEqual(found, Object.fromEntries(Object.entries(LISTS).map(([file, [n]]) => [file, n])), 'open the thing itself (app/src/lib/addresses.ts), or name the reason in LISTS');
});

test('the two rules see what they are for', () => {
  for (const bad of ['to={`/journal?entry=${id}`}', "navigate('/documents/' + id)", 'to={`/items/${id}`}', '`/contacts?contact=${id}`', '`/bills?tab=open&bill=${id}`', '`/contacts?focus=${id}`']) assert.match(bad, THING);
  for (const bad of ['<Link to="/journal">', "{ to: '/contacts', labelKey }", "navigate('/bills')"]) assert.match(bad, BARE);
  for (const good of ["navigate('/documents/new')", 'to="/journal?new=1"', "path: '/contacts'"]) {
    assert.doesNotMatch(good, THING);
    assert.doesNotMatch(good, BARE);
  }
});
