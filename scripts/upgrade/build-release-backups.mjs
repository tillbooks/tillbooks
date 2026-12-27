#!/usr/bin/env node
/**
 * Three backups made by a PUBLISHED release itself, and the small book they were made of.
 *
 *   mkdir /tmp/pkg && cd /tmp/pkg && npm install tillbooks@1.0.0-beta.11
 *   node scripts/upgrade/build-release-backups.mjs --package /tmp/pkg/node_modules/tillbooks
 *
 * It runs the release's own verbs in this process on a book in a temporary folder (never `~/.till`), backs up each company
 * with `create_backup`, and writes the book and the backups as SQL text to `test/upgrade/backups/`.
 *
 * SYNTHETIC BY CONSTRUCTION: every name, place and amount is invented here. The places are small ones and no price
 * or entry is a round amount, so that the private-data scan, which knows real postcodes, towns and amounts, meets none by chance.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

import { bookDigest, dumpBook, restoreBook } from '../../test/upgrade/lib/book-sql.mjs';

const at = process.argv.indexOf('--package');
if (at < 0 || process.argv[at + 1] === undefined) {
  console.error('usage: node scripts/upgrade/build-release-backups.mjs --package <installed tillbooks folder>');
  process.exit(2);
}
const pkg = resolve(process.argv[at + 1]);
const release = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version;
const out = resolve(import.meta.dirname, '../../test/upgrade/backups');

const work = mkdtempSync(join(tmpdir(), 'till-release-backups-'));
const banned = [userInfo().username, hostname(), homedir(), work].filter((s) => s.length >= 4 && s !== 'root');
for (const d of ['home', 'support', 'copies']) mkdirSync(join(work, d));
Object.assign(process.env, { HOME: join(work, 'home'), TILL_SUPPORT_DIR: join(work, 'support'), TILL_BACKUP_DIR: join(work, 'copies'), TZ: 'Europe/Zurich' });

try {
  const { makeApiDeps } = await import(pathToFileURL(join(pkg, 'dist/api/mcp.js')).href);
  const { getAction } = await import(pathToFileURL(join(pkg, 'dist/api/registry.js')).href);
  const { store, deps } = makeApiDeps(join(work, 'till.db'));
  let n = 0;
  const must = async (verb, input) => {
    const r = await getAction(verb).run({ ...deps, actor: 'studio', origin: deps.origin }, { idempotencyKey: `backup-book-${(n += 1)}`, ...input });
    if (r.ok !== true) throw new Error(`${verb} was refused: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };

  // The first company: two customers, two invoices, three entries of its own.
  const ws = { workspaceId: (await must('create_workspace', { name: 'Schreinerei Tannhalde GmbH', legalForm: 'gmbh' })).workspaceId };
  await must('set_creditor_profile', { ...ws, address: { street: 'Sägeweg', buildingNo: '17', zip: '7546', town: 'Ardez', country: 'CH' } });
  // No bank account is invented here, so the invoices go out without a payment part.
  await must('settings_set', { ...ws, key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'So arbeiten wir' });
  await must('vat_configure', { ...ws, method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST' });
  const customer = async (name, street, houseNo, zip, city) => (await must('create_contact', { ...ws, partyRole: 'customer', name, address: { street, houseNo, zip, city, country: 'CH' } })).contact.id;
  const pension = await customer('Pension Föhrenblick', 'Bachgasse', '23', '6487', 'Göschenen');
  const club = await customer('Verein Bergwiese', 'Oberer Rain', '9', '9658', 'Wildhaus');
  const invoice = async (contactId, supplyDate, lines) => {
    const doc = (await must('create_document', { ...ws, type: 'invoice', contactId, supplyDate, lines })).document.id;
    await must('issue_invoice', { ...ws, invoiceId: doc });
  };
  await invoice(pension, '2026-03-17', [
    { description: 'Türrahmen einpassen', quantityMilli: 3250, unitPriceMinor: 11835, taxCode: 'UST81' },
    { description: 'Lärchenbretter', quantityMilli: 7000, unitPriceMinor: 2645, taxCode: 'UST81' },
  ]);
  await invoice(club, '2026-05-06', [{ description: 'Sitzbank ausbessern', quantityMilli: 1750, unitPriceMinor: 10715, taxCode: 'UST81' }]);
  const entry = (date, description, debit, credit, amount) => must('post_entry', { ...ws, date, source: 'manual', description, lines: [{ account: debit, debit: amount }, { account: credit, credit: amount }] });
  await entry('2026-02-11', 'Schleifpapier bar', '6500', '1000', 3785);
  await entry('2026-04-23', 'Sägeblätter schärfen', '6500', '1020', 14365);
  await entry('2026-06-19', 'Porto', '6500', '1000', 1295);
  // The second one changes nothing, the third has a few settings of its own.
  const plain = (await must('create_workspace', { name: 'Unberührt Muster AG', legalForm: 'ag' })).workspaceId;
  const own = (await must('create_workspace', { name: 'Eigenwillig Muster GmbH', legalForm: 'gmbh' })).workspaceId;
  for (const [key, value] of [['creditor_payments.vendor_hold', 'honor'], ['dunning.interest_from', 'due_date'], ['assets.pro_rata', 'actual_days']]) await must('settings_set', { workspaceId: own, key, value, reason: 'So arbeiten wir' });

  const Database = createRequire(join(pkg, 'package.json'))('better-sqlite3');
  const files = new Map();
  const dump = (name, db) => {
    const sql = dumpBook(db);
    const again = new Database(':memory:');
    restoreBook(again, sql);
    if (bookDigest(again) !== bookDigest(db)) throw new Error(`${name}: the SQL text does not rebuild the file`);
    again.close();
    if (banned.some((s) => sql.includes(s))) throw new Error(`${name} names this computer: nothing written`);
    files.set(name, sql);
  };
  // The book as it stood before the backups: their own rows name the folder they lie in.
  dump(`${release}.book.sql.gz`, store.db);
  let i = 0;
  for (const workspaceId of [ws.workspaceId, plain, own]) {
    const { artifactRef } = await must('create_backup', { workspaceId });
    const file = new Database(join(artifactRef, 'data.sqlite'), { readonly: true });
    dump(`${release}.${(i += 1)}.sql.gz`, file);
    file.close();
  }
  store.close?.();
  for (const [name, sql] of files) writeFileSync(join(out, name), gzipSync(Buffer.from(sql, 'utf8'), { level: 9 }));
  console.log(`${files.size} files written for ${release}: ${[...files.keys()].join(', ')}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
