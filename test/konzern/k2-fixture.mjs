// A46 K2: the shared world of the K2 tests. Every company, person, account and amount is invented (Muster Holding AG
// the parent, Muster Handel AG and Muster Service GmbH its members, Muster Immobilien AG and Muster Vertrieb GmbH in
// some tests). The local person `studio` minted every company and created the group, so it holds both group rights.
import assert from 'node:assert/strict';

import { call, groupFile, makeGroup, seatPerson } from './fixture.mjs';

export const STUDIO = (deps) => ({ ...deps, actor: 'studio' });

/** `n` companies (each with one posted entry), a group over the first `members` of them, at `depth`. */
export function k2World({ n = 3, members = n, depth = 'off', key = 'k2' } = {}) {
  const { deps, companies } = groupFile(n);
  const g = makeGroup(deps, companies.slice(0, members), `${key}-g`);
  if (depth !== 'off') setDepth(deps, g, depth, `${key}-depth`);
  return { deps, g, companies, P: companies[0], H: companies[1], S: companies[2], I: companies[3], V: companies[4] };
}

export function setDepth(deps, groupId, value, key = `depth-${value}`) {
  const r = call(STUDIO(deps), 'group_setting_set', { groupId, key: 'group.depth', value, idempotencyKey: key });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
}

export function groupKey(deps, groupId, key, value, idem = `k-${key}-${value}`) {
  const r = call(STUDIO(deps), 'group_setting_set', { groupId, key, value, idempotencyKey: idem });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
}

/** A company key set in the company's own seat. */
export function companyKey(deps, company, key, value) {
  const r = call(STUDIO(deps), 'settings_set', { workspaceId: company, key, value, idempotencyKey: `ck-${company}-${key}-${value}` });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
}

export function accountId(deps, company, number) {
  return deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(company, number)?.id;
}

/** Create a company account (the company's own verb) and answer its id. */
export function createAccount(deps, company, number, name, type) {
  const r = call(STUDIO(deps), 'create_account', { workspaceId: company, number, name, type, idempotencyKey: `acc-${company}-${number}` });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.accountId;
}

/** Flag a company account as Konzernkonto (needs the group at `intercompany`). */
export function flag(deps, company, number, extra = {}) {
  const r = call(STUDIO(deps), 'update_account', { workspaceId: company, accountId: accountId(deps, company, number), icAccount: true, ...extra });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
}

/** Post one two-line entry in `company` as the local person. */
export function post(deps, company, { debit, credit, amount, date = '2026-07-01', key, partner, source = 'manual', actor = 'studio' }) {
  return call({ ...deps, actor }, 'post_entry', {
    workspaceId: company,
    date,
    description: 'Konzernverrechnung',
    source,
    idempotencyKey: key,
    lines: [
      { account: accountId(deps, company, debit), debit: amount, ...(partner !== undefined ? { partner } : {}) },
      { account: accountId(deps, company, credit), credit: amount },
    ],
  });
}

export function rowCount(deps, table, where = '1 = 1', ...params) {
  return deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params).n;
}

/** Every row of every company table that carries `workspace_id`, for one company: a before/after census. */
export function companyCensus(deps, company, skip = ['audit_log', 'audit_head']) {
  const tables = deps.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%workspace_id%'")
    .all()
    .map((r) => r.name)
    .filter((t) => !skip.includes(t));
  const out = {};
  for (const t of tables) {
    const cols = deps.store.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    if (!cols.includes('workspace_id')) continue;
    out[t] = JSON.stringify(deps.store.db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ? ORDER BY rowid`).all(company));
  }
  return out;
}

/**
 * Seat `actor` in `company` with a role that may manage members but not read the books: the group gate hides
 * `company` from it (its readers are refused there), the K1 way.
 */
export function hideFrom(deps, company, actor, email) {
  const role = call(STUDIO(deps), 'define_role', { workspaceId: company, name: 'Nur Mitglieder', capabilities: ['manage_members'], idempotencyKey: `k2-role-${company}-${actor}` });
  assert.equal(role.ok, true, JSON.stringify(role));
  seatPerson(deps, company, actor, email, role.roleId);
}

/** A second group in the same file over `companies` (two-group fixture, §3.3). */
export function secondGroup(deps, companies, key = 'k2-g2') {
  const r = call(STUDIO(deps), 'group_set', { name: 'Muster Zweitgruppe', parentCompanyId: companies[0], members: companies.slice(1), idempotencyKey: key });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.groupId;
}

export function auditLogCount(deps, company) {
  return rowCount(deps, 'audit_log', 'workspace_id = ?', company);
}

/** A Konzern world at `depth` with 1140 created and flagged in the parent (Muster Holding AG). */
export function icWorld({ depth = 'intercompany', n = 3, members = n } = {}) {
  const w = k2World({ n, members, depth });
  createAccount(w.deps, w.P, '1140', 'Forderungen Konzern', 'asset');
  flag(w.deps, w.P, '1140');
  return w;
}

/** The partner stored on the line of `entryId` that sits on account `number`. */
export function linePartner(deps, entryId, number) {
  return deps.store.db
    .prepare('SELECT l.ic_partner_company AS p FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = ?')
    .get(entryId, number)?.p;
}

export function entryCount(deps, company) {
  return rowCount(deps, 'journal_entry', "workspace_id = ? AND status = 'posted'", company);
}

/**
 * Issue a CHF invoice in `company` whose revenue line books on `revenueNumber` (set as the company's default
 * revenue account). The creditor IBAN is the published sample QR-IBAN the sales suites use; the customer is invented.
 */
export function issueInvoiceOn(deps, company, revenueNumber, key) {
  const c = (name, input) => {
    const r = call(STUDIO(deps), name, { workspaceId: company, ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  c('vat_seed_defaults', {});
  c('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  c('settings_set', { key: 'invoices.default_revenue_account', value: revenueNumber, idempotencyKey: `${key}-rev` });
  c('set_creditor_profile', {
    creditorName: 'Muster Holding AG',
    address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const contact = c('create_contact', {
    partyRole: 'customer',
    name: 'Muster Service GmbH',
    address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' },
    idempotencyKey: `${key}-contact`,
  });
  const doc = c('create_document', {
    type: 'invoice',
    contactId: contact.contact.id,
    currency: 'CHF',
    lines: [{ description: 'Konzernleistung', unitPriceMinor: 100000, taxCode: 'UST81' }],
    idempotencyKey: `${key}-doc`,
  });
  return call(STUDIO(deps), 'issue_invoice', { workspaceId: company, invoiceId: doc.document.id, idempotencyKey: key });
}

/** One DBIT camt line of CHF 50.00 on a fresh Bankkonto (the published SIX sample IBAN), booked onto `number`. */
export function bookBankLineOnto(deps, company, number, key) {
  const bank = call(STUDIO(deps), 'create_bank_account', {
    workspaceId: company,
    name: 'Kantonalbank Kontokorrent',
    iban: 'CH93 0076 2011 6238 5295 7',
    currency: 'CHF',
    ledgerAccountId: accountId(deps, company, '1020'),
    idempotencyKey: `${key}-bank`,
  });
  assert.equal(bank.ok, true, JSON.stringify(bank));
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>${key}-msg</MsgId><CreDtTm>2026-03-05T08:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${key}-STMT</Id><ElctrncSeqNb>1</ElctrncSeqNb>
<FrToDt><FrDtTm>2026-03-01T00:00:00</FrDtTm><ToDtTm>2026-03-01T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>CH9300762011623852957</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">950.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Ntry><NtryRef>${key}-NTRY</NtryRef><Amt Ccy="CHF">50.00</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-03-01</Dt></BookgDt><ValDt><Dt>2026-03-01</Dt></ValDt>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>ICDT</Cd><SubFmlyCd>OTHR</SubFmlyCd></Fmly></Domn></BkTxCd>
</Ntry></Stmt></BkToCstmrStmt></Document>`;
  const imported = call(STUDIO(deps), 'import_camt', { workspaceId: company, bankAccountId: bank.bankAccountId, xml, idempotencyKey: `${key}-import` });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  const bankTxnId = deps.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND statement_id = ?').get(company, imported.statementId).id;
  return call(STUDIO(deps), 'book_bank_line', {
    workspaceId: company,
    bankTxnId,
    target: { kind: 'accounts', legs: [{ accountId: accountId(deps, company, number), amountMinor: 5000 }] },
    idempotencyKey: key,
  });
}
