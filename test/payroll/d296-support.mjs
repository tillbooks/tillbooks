// @ts-nocheck
// D296 (A24 US-A24.9, US-A24.11): shared support for the payroll door lints, the per_person golden and the
// summary canary. The verb list is DERIVED from the registry, never typed here.
//
// SYNTHETIC BY CONSTRUCTION: the canary person (name, AHV number, IBAN, free text) is invented. The AHV number
// carries a valid EAN-13 check digit and the IBAN a valid mod-97 check, so both pass the engine's own checks,
// and neither belongs to anybody.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { cleanGitEnv } from '../lib/git-env.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { SCENARIOS, PERSON_SEAT_VERBS, fixture } from '../api/conformance-contract.mjs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// --- The per_person golden's recording guard (code critic 19.12.2026 F5) ------------------------------------

/** The merge base the golden was recorded at, before the summary path existed. */
export const GOLDEN_MERGE_BASE = '1b782e80019aaa23be308a0269c5a06c6a30b617';

/** Every file under `dir`, recursively. */
function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

/**
 * Why recording the golden here would be wrong, or null when it is allowed. Recording is allowed ONLY where the
 * engine source is the merge base's, byte for byte (no diff and no untracked file under `src/` or in `tsconfig.json`
 * against `GOLDEN_MERGE_BASE`), and the dist was built from that source: no dist file is older than the newest source
 * file, and no module the summary branch added (`dist/core/payroll/glDetail.js`) is present. A plain re-record on the
 * branch that changes the posting therefore fails loudly instead of rewriting the fixture to match itself.
 */
export function goldenRecordingRefusal(root = ROOT) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('cat-file', '-e', `${GOLDEN_MERGE_BASE}^{commit}`);
  } catch {
    return `the merge base ${GOLDEN_MERGE_BASE} is not in this repository`;
  }
  const changed = git('diff', '--name-only', GOLDEN_MERGE_BASE, '--', 'src', 'tsconfig.json').trim();
  if (changed !== '') return `the engine source differs from the merge base ${GOLDEN_MERGE_BASE}: ${changed.split('\n').slice(0, 5).join(', ')}`;
  const untracked = git('ls-files', '--others', '--exclude-standard', '--', 'src').trim();
  if (untracked !== '') return `untracked engine source beside the merge base: ${untracked.split('\n').slice(0, 5).join(', ')}`;
  if (existsSync(join(root, 'dist', 'core', 'payroll', 'glDetail.js'))) return 'the dist holds a module the summary branch added (glDetail.js): rebuild from the merge base';
  const newestSrc = Math.max(...filesUnder(join(root, 'src')).map((f) => statSync(f).mtimeMs));
  const oldestDist = Math.min(...filesUnder(join(root, 'dist')).filter((f) => f.endsWith('.js')).map((f) => statSync(f).mtimeMs));
  if (!(oldestDist >= newestSrc)) return 'the dist is older than the engine source: run the build at the merge base first';
  return null;
}

// --- The derived verb list (critic 18.12.2026, F2) --------------------------------------------------------

/** The payroll and HR action files: every verb defined in one is a payroll write verb when it writes. */
export function payrollActionFiles() {
  return readdirSync(join(ROOT, 'src', 'api'))
    .filter((f) => /^payroll.*-actions\.ts$/.test(f) || f === 'hr-actions.ts')
    .sort();
}

/** The verbs a file defines, read from its source (`ctxAction('name'`, `...Action('name'`). */
function verbsDefinedIn(file) {
  const src = readFileSync(join(ROOT, 'src', 'api', file), 'utf8');
  return [...src.matchAll(/Action\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]);
}

const FAMILY = /^(hr|payroll)\./;

/** Whether a capability rule names a right of the hr.* or payroll.* family. */
function ruleNamesFamily(rule) {
  if (typeof rule === 'string') return FAMILY.test(rule);
  if (Array.isArray(rule)) return rule.some((c) => FAMILY.test(c));
  // A computed capability counts when its own source names one (never through a generic lookup).
  if (typeof rule === 'function') return /'(hr|payroll)\.[a-z_]+'/.test(String(rule));
  return false;
}

/**
 * Every write verb of `ACTIONS` whose capability names an hr.* or payroll.* right, or which a payroll or HR action
 * file defines. Sorted. A new verb joins on its own. The inputs are injectable so a test can prove the list is
 * computed, not typed: a probe verb added to the actions joins it.
 */
export function derivePayrollWriteVerbs({ actions = ACTIONS, ruleOf = (n) => CAPABILITY_FOR_ACTION[n], definedIn = new Set(payrollActionFiles().flatMap(verbsDefinedIn)) } = {}) {
  return actions
    .filter((a) => String(a.kind).startsWith('write'))
    .map((a) => a.name)
    .filter((n) => definedIn.has(n) || ruleNamesFamily(ruleOf(n)))
    .sort();
}

/** Expense claims: checked and excluded from D296 (A24 US-A24.9, F2). */
export const EXCLUDED_REASON = 'an expense claim is not wage detail: out of D296\'s scope, as today';
export const isExpenseVerb = (n) => n.startsWith('expense_');

// --- The canary person ------------------------------------------------------------------------------------

export const CANARY = Object.freeze({
  first: 'Zorvana',
  last: 'Quillfeather',
  ahv: '756.9876.5432.17',
  iban: 'CH5700762000000777777',
  text: 'Kanarienvogel Notiz 7Q',
});

/** The text tokens lint (b) looks for (never an amount). */
export const CANARY_TOKENS = Object.freeze([CANARY.first, CANARY.last, CANARY.ahv, CANARY.ahv.replace(/\./g, ''), CANARY.iban, CANARY.text]);

/** The conformance scenarios' own person, replaced by the canary in every string input. */
const SCENARIO_PERSON = [
  [/\bAlex\b/g, CANARY.first],
  [/Muster/g, CANARY.last],
  [/756\.\d{4}\.\d{4}\.\d{2}/g, CANARY.ahv],
  [/CH8600762000000100001/g, CANARY.iban],
];

/** Free-text inputs a verb takes: each is filled with the canary text where the verb's schema has it. */
const FREE_TEXT_FIELDS = ['description', 'ref', 'reason', 'note', 'notes', 'personnelRef'];

function canaryString(s) {
  let out = s;
  for (const [re, to] of SCENARIO_PERSON) out = out.replace(re, to);
  return out;
}

function deepCanary(value) {
  if (typeof value === 'string') return canaryString(value);
  if (Array.isArray(value)) return value.map(deepCanary);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'contentBase64' && typeof v === 'string') {
        out[k] = Buffer.from(canaryString(Buffer.from(v, 'base64').toString('utf8'))).toString('base64');
      } else if (k === 'description' && typeof v === 'string') {
        // A provider line that names its person beside the amount (the case D296 exists for).
        out[k] = `${CANARY.first} ${CANARY.last} ${CANARY.text}`;
      } else out[k] = deepCanary(v);
    }
    return out;
  }
  return value;
}

/** The canary form of one input of `verb`: every string input carries the person, every free-text field the text. */
export function canaryInput(verb, input) {
  const out = deepCanary(input);
  const props = getAction(verb)?.inputSchema?.properties ?? {};
  for (const f of FREE_TEXT_FIELDS) {
    if (props[f]?.type !== 'string') continue;
    // A personnel reference is at most 35 characters (SPS); every other free text carries the whole person.
    out[f] = f === 'personnelRef' ? `${CANARY.first} ${CANARY.last}` : `${CANARY.text} ${CANARY.first} ${CANARY.last} ${CANARY.ahv} ${CANARY.iban}`;
  }
  return out;
}

// --- Running one verb -------------------------------------------------------------------------------------

/**
 * Run the conformance scenario of `verb` in a fresh fixture (frozen clock, seeded ids), with `payroll.gl_detail`
 * set to `glDetail` first (by a person: the key is human-only) when given. With `canary`, every payroll write the
 * scenario issues (its setup included) carries the canary person.
 */
export function runScenario(verb, { glDetail, canary = false } = {}) {
  const fx = fixture();
  if (glDetail !== undefined) {
    const set = getAction('settings_set').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, key: 'payroll.gl_detail', value: glDetail, idempotencyKey: `gl-${glDetail}` });
    if (!set.ok) throw new Error(`settings_set payroll.gl_detail failed: ${JSON.stringify(set)}`);
  }
  const verbs = new Set(derivePayrollWriteVerbs());
  if (canary) {
    const inner = fx.call;
    fx.call = (name, input) => inner(name, verbs.has(name) || name === 'files_upload' ? canaryInput(name, input) : input);
  }
  const build = SCENARIOS[verb];
  if (build === undefined) throw new Error(`no conformance scenario for ${verb}`);
  let input = build(fx);
  if (canary) input = canaryInput(verb, input);
  // A verb only a person may call (`PERSON_SEAT_VERBS`, e.g. the L2 shadow writes) runs as the Studio seat, as in conformance.
  const seat = PERSON_SEAT_VERBS.has(verb) ? { ...fx.deps, actor: 'studio' } : fx.deps;
  const before = ledgerAndBankRows(fx);
  const answer = getAction(verb).run(seat, input);
  return { fx, input, before, answer };
}

// --- The camt return of every payment order a run made ----------------------------------------------------

const major = (minor) => (minor / 100).toFixed(2);

function ntry(ref, date, amountMinor, txs, pmtInfId, returned = false) {
  // A return is a credit: the importer reads its counterparty from the debtor side, so the person stands there too.
  const parties = (t) =>
    (returned ? `<Dbtr><Pty><Nm>${t.name}</Nm></Pty></Dbtr><DbtrAcct><Id><IBAN>${t.iban}</IBAN></Id></DbtrAcct>` : '') +
    `<Cdtr><Pty><Nm>${t.name}</Nm></Pty></Cdtr><CdtrAcct><Id><IBAN>${t.iban}</IBAN></Id></CdtrAcct>`;
  const tx = txs
    .map(
      (t, i) => `<TxDtls><Refs><AcctSvcrRef>${ref}-${i + 1}</AcctSvcrRef><EndToEndId>${t.e2e}</EndToEndId></Refs><Amt Ccy="CHF">${major(t.amountMinor)}</Amt>
<RltdPties>${parties(t)}</RltdPties><RmtInf><Ustrd>${t.ustrd}</Ustrd></RmtInf></TxDtls>`,
    )
    .join('\n');
  const btch = pmtInfId !== null ? `<Btch><PmtInfId>${pmtInfId}</PmtInfId><NbOfTxs>${txs.length}</NbOfTxs></Btch>` : '';
  // A returned payment (an R-transaction) comes back as a credit flagged RvslInd, with the same parties.
  return `<Ntry><NtryRef>${ref}</NtryRef><Amt Ccy="CHF">${major(amountMinor)}</Amt><CdtDbtInd>${returned ? 'CRDT' : 'DBIT'}</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><RvslInd>${returned ? 'true' : 'false'}</RvslInd><BookgDt><Dt>${date}</Dt></BookgDt><ValDt><Dt>${date}</Dt></ValDt>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>ICDT</Cd><SubFmlyCd>${txs.length > 1 ? 'DMCT' : 'AUTT'}</SubFmlyCd></Fmly></Domn></BkTxCd>
<NtryDtls>${btch}
${tx}</NtryDtls></Ntry>`;
}

/**
 * Import, through `import_camt`, the bank's return of every payment order the scenario's payroll made: each net-pay
 * run as one batch booking (D81 fans it out per TxDtls) and each advance as one booking. Answers the import results.
 * With `into` ({ workspaceId, bankAccountId }) the statements land in that book's account instead.
 */
export function importPayrollReturns(fx, { returned = false, into = undefined } = {}) {
  const db = fx.deps.store.db;
  const ws = fx.workspaceId;
  const results = [];
  const runs = db.prepare('SELECT id, bank_account_id, execution_date, file_total_minor, pmt_inf_id FROM payroll_net_pay_runs WHERE workspace_id = ? ORDER BY id').all(ws);
  const advances = db
    .prepare(`SELECT a.id, a.bank_account_id, a.paid_on, a.amount_minor, a.creditor_iban, e.first_name, e.last_name FROM payroll_advances a JOIN employee e ON e.id = a.employee_id WHERE a.workspace_id = ? ORDER BY a.id`)
    .all(ws);
  const byAccount = new Map();
  const add = (bankAccountId, date, entry) => {
    const list = byAccount.get(bankAccountId) ?? [];
    list.push({ date, entry });
    byAccount.set(bankAccountId, list);
  };
  let n = 0;
  for (const r of runs) {
    const items = db.prepare('SELECT amount_minor, creditor_name, creditor_iban, end_to_end_id, reference FROM payroll_net_pay_items WHERE workspace_id = ? AND run_id = ? ORDER BY seq').all(ws, r.id);
    n += 1;
    add(
      r.bank_account_id,
      r.execution_date,
      ntry(`NP${n}`, r.execution_date, r.file_total_minor, items.map((i) => ({ e2e: i.end_to_end_id, amountMinor: i.amount_minor, name: i.creditor_name, iban: i.creditor_iban, ustrd: i.reference ?? 'Lohn' })), r.pmt_inf_id),
    );
    if (returned && items.length > 0) {
      // The bank returns the first salary of the run (a closed account): one reversal line with its parties.
      const i = items[0];
      n += 1;
      add(r.bank_account_id, r.execution_date, ntry(`NR${n}`, r.execution_date, i.amount_minor, [{ e2e: i.end_to_end_id, amountMinor: i.amount_minor, name: i.creditor_name, iban: i.creditor_iban, ustrd: `Retoure ${i.creditor_name}` }], null, true));
    }
  }
  for (const a of advances) {
    n += 1;
    // The advance's end-to-end id is `compactReference('E', advanceId)` (payout.ts), read back from its pain.001.
    const xml = readPain(fx, a.id);
    const e2e = /<EndToEndId>([^<]+)<\/EndToEndId>/.exec(xml)?.[1] ?? 'NOTPROVIDED';
    const party = { e2e, amountMinor: a.amount_minor, name: `${a.first_name} ${a.last_name}`, iban: a.creditor_iban, ustrd: 'Lohnvorschuss' };
    add(a.bank_account_id, a.paid_on, ntry(`AV${n}`, a.paid_on, a.amount_minor, [party], null));
    if (returned) {
      n += 1;
      add(a.bank_account_id, a.paid_on, ntry(`AR${n}`, a.paid_on, a.amount_minor, [{ ...party, ustrd: `Retoure Lohnvorschuss ${party.name}` }], null, true));
    }
  }
  let s = 0;
  for (const [bankAccountId, list] of byAccount) {
    s += 1;
    // `into` (code critic 19.12.2026 F4): the same bank return imported into ANOTHER book's account (§H-TENANT).
    const target = into ?? { workspaceId: ws, bankAccountId };
    const iban = db.prepare('SELECT iban FROM bank_account WHERE workspace_id = ? AND id = ?').get(target.workspaceId, target.bankAccountId).iban.replace(/\s/g, '');
    const dates = list.map((l) => l.date).sort();
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>D296-RET-${s}</MsgId><CreDtTm>${dates[dates.length - 1]}T20:00:00</CreDtTm></GrpHdr>
<Stmt><Id>D296-RET-${s}</Id><ElctrncSeqNb>${s}</ElctrncSeqNb>
<FrToDt><FrDtTm>${dates[0]}T00:00:00</FrDtTm><ToDtTm>${dates[dates.length - 1]}T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>${iban}</IBAN></Id></Acct>
${list.map((l) => l.entry).join('\n')}
</Stmt></BkToCstmrStmt></Document>`;
    results.push(getAction('import_camt').run(fx.deps, { workspaceId: target.workspaceId, bankAccountId: target.bankAccountId, xml, idempotencyKey: `d296-ret-${s}` }));
  }
  return results;
}

/** The pain.001 of an advance, read back as its owner (the scenario's own seat). */
function readPain(fx, advanceId) {
  const row = fx.deps.store.db.prepare('SELECT pain_file_id FROM payroll_advances WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, advanceId);
  const got = getAction('files_get_content').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, fileId: row.pain_file_id });
  return got.ok ? Buffer.from(got.contentBase64, 'base64').toString('utf8') : '';
}

// --- What a payroll write leaves in the ledger and the bank tables ----------------------------------------

/** The rows lint (b) and the golden read: the ledger, the bank tables and the files linked to an entry or a line. */
export function ledgerAndBankRows(fx) {
  const db = fx.deps.store.db;
  const ws = fx.workspaceId;
  const entries = db.prepare('SELECT * FROM journal_entry WHERE workspace_id = ? ORDER BY rowid').all(ws);
  const ids = entries.map((e) => e.id);
  const lines = ids.length === 0 ? [] : db.prepare(`SELECT * FROM journal_line WHERE entry_id IN (${ids.map(() => '?').join(',')}) ORDER BY rowid`).all(...ids);
  const bankTxn = db.prepare('SELECT * FROM bank_txn WHERE workspace_id = ? ORDER BY rowid').all(ws);
  const bankTxnDetail = db.prepare('SELECT * FROM bank_txn_detail WHERE workspace_id = ? ORDER BY rowid').all(ws);
  const bankTxnFact = db.prepare('SELECT * FROM bank_txn_fact WHERE workspace_id = ? ORDER BY rowid').all(ws);
  const linked = db
    .prepare(
      `SELECT * FROM stored_file f WHERE f.workspace_id = ? AND (
         (f.entity_kind IN ('journal_entry', 'entry') AND f.entity_id IN (SELECT id FROM journal_entry WHERE workspace_id = f.workspace_id))
         OR (f.entity_kind IN ('bank_txn', 'bank_line') AND f.entity_id IN (SELECT id FROM bank_txn WHERE workspace_id = f.workspace_id)))
       ORDER BY rowid`,
    )
    .all(ws)
    .map((f) => {
      const got = getAction('files_get_content').run({ ...fx.deps, actor: 'studio' }, { workspaceId: ws, fileId: f.id });
      return { ...f, content: got.ok ? Buffer.from(got.contentBase64, 'base64').toString('utf8') : null };
    });
  return { journal_entry: entries, journal_line: lines, bank_txn: bankTxn, bank_txn_detail: bankTxnDetail, bank_txn_fact: bankTxnFact, stored_file: linked };
}
