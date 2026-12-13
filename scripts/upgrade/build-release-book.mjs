#!/usr/bin/env node
/**
 * Build the upgrade fixture of one PUBLISHED release: a customised book written by that release itself.
 *
 *   node scripts/upgrade/build-release-book.mjs --release 1.0.0-beta.8
 *
 * What it does, in a temporary folder it removes again:
 *   1. installs `tillbooks@<release>` from npm;
 *   2. starts that release (`till up --no-open`) on a throwaway book, with HOME, the support folder and the
 *      book path all inside the temporary folder, so it can never touch a real `~/.till`;
 *   3. drives the release's own REST verbs as the person at the Studio (the Studio key of that launch):
 *      the demo company with a customisation (setting overrides, money-path ones among them, a custom field
 *      with a value, a saved view, a document template, a bank rule from an imported line, an automation
 *      rule, a posted entry, a configuration package), a second company that changes nothing, and a third
 *      where every setting the release accepts is moved off its default;
 *   4. stops the release and writes two files to `test/upgrade/books/`:
 *        <release>.sql.gz  the whole book as SQL text (see `test/upgrade/lib/book-sql.mjs` for why text),
 *        <release>.json    the release, what was set, and what the release itself answered at the end.
 *
 * SYNTHETIC BY CONSTRUCTION: every name, IBAN and amount below is invented (the IBAN is the published SIX
 * sample). The script reads no existing book, no export and no key. Before it writes, it refuses an export
 * that names this computer (user, host, home or temporary folder) or carries the launch's Studio key.
 *
 * A verb an older release does not have is recorded as skipped, never an error: the suite checks what the
 * release could do. Run it once per published release (`node ops/release.mjs plan <version>` lists the step).
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { bookDigest, dumpBook, restoreBook } from '../../test/upgrade/lib/book-sql.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function argOf(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}
const RELEASE = argOf('release');
const OUT_DIR = resolve(repoRoot, argOf('out', 'test/upgrade/books'));
const KEEP = process.argv.includes('--keep');
if (RELEASE === undefined || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(RELEASE)) {
  console.error('usage: node scripts/upgrade/build-release-book.mjs --release <published version> [--out <dir>] [--keep]');
  process.exit(2);
}

const log = (line) => console.log(`[release-book ${RELEASE}] ${line}`);

// --- the customisation, as data ---------------------------------------------------------------------------

/** The person's choices on the demo company. A key a release does not know is recorded as skipped. */
const CHOSEN_SETTINGS = [
  ['dunning.interest_from', 'due_date'], // money path
  ['payments.write_off_account', 'loss_account'], // money path
  ['assets.pro_rata', 'actual_days'], // money path
  ['payroll.month_guard', 'warn'], // money path
  ['invoices.issue_without_payment_part', 'allow'], // money path, a key whose default moved once (D232)
  ['payroll.export_missing_ahv', 'allow'], // money path, a key whose default moved once (D253)
  ['dunning.letter_date', 'today'], // money path
  ['assets.cross_year_sale', 'refuse'], // money path
  ['bank.contact_booking_mode', 'anzahlung'], // money path
  ['checklists.attention_window_days', 30],
  ['payroll.nonregular_reason', 'all'], // a key a later release retired (D204)
];

const SAMPLE_IBAN = 'CH93 0076 2011 6238 5295 7'; // the published SIX sample IBAN
const COUNTERPARTY_IBAN = 'CH5604835012345678009'; // published sample
const COUNTERPARTY = 'Papeterie Lindenhof AG';

/** A minimal camt.053.001.08 statement with one booked debit from an invented counterparty. */
function camtXml({ statementId, seqNb, iban, entryRef, amountMinor, date }) {
  const amount = (amountMinor / 100).toFixed(2);
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>${statementId}-msg</MsgId><CreDtTm>${date}T08:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${statementId}</Id><ElctrncSeqNb>${seqNb}</ElctrncSeqNb>
<FrToDt><FrDtTm>${date}T00:00:00</FrDtTm><ToDtTm>${date}T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>${iban.replaceAll(' ', '')}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">${(1000 - amountMinor / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Ntry><NtryRef>${entryRef}</NtryRef><Amt Ccy="CHF">${amount}</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${date}</Dt></BookgDt><ValDt><Dt>${date}</Dt></ValDt>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>ICDT</Cd><SubFmlyCd>OTHR</SubFmlyCd></Fmly></Domn></BkTxCd>
<NtryDtls><TxDtls><RltdPties><Cdtr><Pty><Nm>${COUNTERPARTY}</Nm></Pty></Cdtr><CdtrAcct><Id><IBAN>${COUNTERPARTY_IBAN}</IBAN></Id></CdtrAcct></RltdPties></TxDtls></NtryDtls>
</Ntry></Stmt></BkToCstmrStmt></Document>`;
}

// --- the release, running ---------------------------------------------------------------------------------

function freePort() {
  return new Promise((done, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
      srv.close(() => done(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'till-release-book-'));
  const install = join(work, 'install');
  const home = join(work, 'home');
  const support = join(work, 'support');
  for (const d of [install, home, support]) mkdirSync(d, { recursive: true });
  const bookPath = join(home, 'book.db');
  let server;
  try {
    // 1. the published package, from npm, into the temporary folder
    writeFileSync(join(install, 'package.json'), JSON.stringify({ name: 'till-release-book', private: true }));
    log('installing from npm');
    const npm = spawnSync('npm', ['install', `tillbooks@${RELEASE}`, '--no-audit', '--no-fund', '--save-exact'], {
      cwd: install,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: home, npm_config_cache: join(work, 'npm-cache') },
    });
    if (npm.status !== 0) throw new Error(`npm install tillbooks@${RELEASE} failed:\n${npm.stderr}`);
    const pkgDir = join(install, 'node_modules', 'tillbooks');
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    if (pkg.version !== RELEASE) throw new Error(`installed ${pkg.version}, wanted ${RELEASE}`);
    const lock = JSON.parse(readFileSync(join(install, 'package-lock.json'), 'utf8'));
    const integrity = lock.packages?.['node_modules/tillbooks']?.integrity ?? null;

    // 2. the release, on a throwaway book
    const port = await freePort();
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      TILL_SUPPORT_DIR: support,
      TILL_DB_PATH: bookPath,
      TILL_PORT: String(port),
      TILL_NO_OPEN: '1',
      TZ: 'Europe/Zurich',
    };
    let output = '';
    server = spawn(process.execPath, [join(pkgDir, 'bin', 'till.mjs'), 'up', '--no-open'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', (d) => (output += d));
    server.stderr.on('data', (d) => (output += d));
    let exited = false;
    server.once('exit', () => (exited = true));

    const keyFiles = [join(support, 'studio.key'), join(home, '.till', 'studio.key')];
    let studioKey;
    const base = `http://127.0.0.1:${port}`;
    const post = async (verb, body) => {
      const res = await fetch(`${base}/api/${verb}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-till-studio-key': studioKey },
        body: JSON.stringify(body ?? {}),
      });
      const text = await res.text();
      try {
        return { status: res.status, ...JSON.parse(text) };
      } catch {
        return { status: res.status, ok: false, error: 'not_json', message: text.slice(0, 200) };
      }
    };
    for (let i = 0; i < 120 && studioKey === undefined; i += 1) {
      if (exited) throw new Error(`the release exited before it served:\n${output}`);
      const file = keyFiles.find((f) => existsSync(f));
      if (file !== undefined) {
        studioKey = readFileSync(file, 'utf8').trim();
        try {
          const probe = await post('list_workspaces', {});
          if (probe.ok !== true) studioKey = undefined;
        } catch {
          studioKey = undefined;
        }
      }
      if (studioKey === undefined) await sleep(250);
    }
    if (studioKey === undefined) throw new Error(`the release did not serve its REST door in 30 s:\n${output}`);
    log(`serving on ${base}`);

    // 3. the customisation, through the release's own verbs
    const steps = [];
    /** Run one verb; record what happened; answer the body (ok or not). */
    const step = async (name, verb, body) => {
      const r = await post(verb, body);
      const unknownVerb = r.status === 404 || r.error === 'unknown_action' || r.error === 'unknown_tool';
      steps.push({ step: name, verb, ok: r.ok === true, ...(r.ok === true ? {} : { skipped: unknownVerb ? 'verb not in this release' : String(r.error ?? r.status) }) });
      return r;
    };
    const must = async (name, verb, body) => {
      const r = await step(name, verb, body);
      if (r.ok !== true) throw new Error(`${name} (${verb}) was refused: ${JSON.stringify(r).slice(0, 400)}`);
      return r;
    };

    const today = new Date().toISOString().slice(0, 10);
    const demo = (await must('demo company', 'create_demo_workspace', { idempotencyKey: 'book-demo' })).workspaceId;
    const plain = (await must('untouched company', 'create_workspace', { name: 'Unberührt Muster AG', legalForm: 'ag', idempotencyKey: 'book-plain' })).workspaceId;
    const everything = (await must('everything company', 'create_workspace', { name: 'Alles Angepasst Muster GmbH', legalForm: 'gmbh', idempotencyKey: 'book-everything' })).workspaceId;
    const ws = { workspaceId: demo };

    // 3a. settings: the person's choices on the demo company
    const chosen = {};
    for (const [key, value] of CHOSEN_SETTINGS) {
      const r = await step(`setting ${key}`, 'settings_set', { ...ws, key, value, reason: 'So arbeiten wir', idempotencyKey: `book-set-${key}` });
      if (r.ok === true) chosen[key] = value;
    }
    if (Object.keys(chosen).length < 4) throw new Error('fewer than four chosen settings were accepted: the recipe no longer fits this release');

    // 3b. settings: everything off its default, on its own company
    const listed = (await must('settings list', 'settings_list', { workspaceId: everything })).settings;
    const offDefault = {};
    const offDefaultRefused = {};
    for (const s of listed) {
      let value;
      if (s.schema?.type === 'enum') value = s.schema.values.find((v) => v !== s.default);
      else if (s.schema?.type === 'boolean') value = !s.default;
      else if (s.schema?.type === 'integer' && typeof s.default === 'number') {
        value = s.schema.max === undefined || s.default + 1 <= s.schema.max ? s.default + 1 : s.default - 1;
        if (s.schema.min !== undefined && value < s.schema.min) value = undefined;
      }
      if (value === undefined) continue;
      const r = await post('settings_set', { workspaceId: everything, key: s.key, value, reason: 'Alles anders', idempotencyKey: `book-all-${s.key}` });
      if (r.ok === true) offDefault[s.key] = value;
      else offDefaultRefused[s.key] = String(r.error ?? r.status);
    }
    steps.push({ step: 'every setting off its default', verb: 'settings_set', ok: true, accepted: Object.keys(offDefault).length, refused: Object.keys(offDefaultRefused).length });
    log(`settings: ${Object.keys(chosen).length} chosen, ${Object.keys(offDefault).length} off default (${Object.keys(offDefaultRefused).length} refused)`);

    // 3c. a custom field with a value, on a demo contact
    const contacts = await must('contacts', 'list_contacts', ws);
    const contact = (contacts.contacts ?? contacts.items ?? [])[0];
    if (contact === undefined) throw new Error('the demo company has no contact');
    const contactId = contact.id ?? contact.contactId;
    await must('custom field', 'define_field', {
      ...ws,
      entityKind: 'contact',
      key: 'kundensegment',
      labelI18n: { 'de-CH': 'Kundensegment', en: 'Customer segment' },
      type: 'text',
      idempotencyKey: 'book-field',
    });
    await must('custom field value', 'set_field_value', { ...ws, entityKind: 'contact', entityId: contactId, fieldKey: 'kundensegment', value: 'Stammkundschaft', idempotencyKey: 'book-field-value' });

    // 3d. a saved view
    const view = await must('saved view', 'create_saved_view', {
      ...ws,
      entityKind: 'contact',
      name: 'Stammkundschaft Zürich',
      filters: { partyRole: 'customer' },
      shared: true,
      idempotencyKey: 'book-view',
    });

    // 3e. a document template, edited after it was made
    const template = await must('document template', 'create_document_template', {
      ...ws,
      documentKind: 'invoice',
      name: 'Rechnung Werkstatt',
      footerI18n: { 'de-CH': 'Zahlbar innert 20 Tagen netto.' },
      idempotencyKey: 'book-template',
    });
    const templateId = template.template?.templateId ?? template.templateId;
    await must('document template edit', 'update_document_template', {
      ...ws,
      templateId,
      patch: { footerI18n: { 'de-CH': 'Besten Dank für den Auftrag. Zahlbar innert 20 Tagen netto.' } },
      idempotencyKey: 'book-template-edit',
    });
    await step('document template default', 'set_default_document_template', { ...ws, documentKind: 'invoice', templateId, idempotencyKey: 'book-template-default' });

    // 3f. a bank rule, saved from an imported line
    const accounts = await must('accounts', 'list_accounts', ws);
    const accountList = accounts.accounts ?? accounts.items ?? [];
    const accId = (number) => {
      const a = accountList.find((x) => String(x.number) === number);
      if (a === undefined) throw new Error(`the demo chart has no account ${number}`);
      return a.id ?? a.accountId;
    };
    const bank = await must('bank account', 'create_bank_account', { ...ws, name: 'Kantonalbank Kontokorrent', iban: SAMPLE_IBAN, currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: 'book-bank' });
    const bankAccountId = bank.bankAccountId ?? bank.bankAccount?.id;
    const imported = await must('camt import', 'import_camt', {
      ...ws,
      bankAccountId,
      xml: camtXml({ statementId: 'BOOK-STMT-1', seqNb: '1', iban: SAMPLE_IBAN, entryRef: 'BOOK-NTRY-1', amountMinor: 4860, date: today }),
      idempotencyKey: 'book-camt',
    });
    const recon = await step('bank lines', 'list_reconciliation', { ...ws, statementId: imported.statementId });
    const bankLine = (recon.unmatched ?? []).find((t) => t.entryRef === 'BOOK-NTRY-1') ?? (recon.unmatched ?? [])[0];
    let bankRule = null;
    if (bankLine !== undefined) {
      const rule = await step('bank rule', 'set_bank_standard', {
        ...ws,
        bankTxnId: bankLine.bankTxnId,
        label: 'Büromaterial',
        accountId: accId('6500'),
        taxCode: null,
        idempotencyKey: 'book-rule',
      });
      if (rule.ok === true) bankRule = rule.standard ?? null;
    }

    // 3g. an automation rule
    const automation = await step('automation rule', 'create_automation_rule', {
      ...ws,
      name: 'Neue Kundschaft begrüssen',
      trigger: { event: 'contact.created' },
      action: { tool: 'tasks_create', inputTemplate: { title: 'Willkommensbrief senden', assigneeUserId: 'studio', idempotencyKey: 'welcome-{{result.contact.id}}' } },
      idempotencyKey: 'book-automation',
    });
    // the rule fires once in the release itself: a new customer gets its welcome task
    await step('automation fires', 'create_contact', { ...ws, partyRole: 'customer', name: 'Gartenbau Sonnmatt AG', idempotencyKey: 'book-new-customer' });

    // 3h. a form layout and a person preference, where the release has them
    await step('form layout', 'forms_set', { ...ws, entityKind: 'item', layout: { hidden: ['stock'] }, reason: 'Kein Lager', idempotencyKey: 'book-form' });
    await step('person preference', 'prefs_set', { ...ws, key: 'appearance.theme', value: 'dark' });

    // 3i. one posted entry beside the demo's own
    await must('posted entry', 'post_entry', {
      ...ws,
      date: today,
      source: 'manual',
      description: 'Büromaterial bar',
      lines: [
        { account: accId('6500'), debit: 4860 },
        { account: accId('1000'), credit: 4860 },
      ],
      idempotencyKey: 'book-entry',
    });

    // 3j. what the release itself answers at the end (the suite compares the upgraded book with these)
    const answers = {};
    const read = async (name, verb, body) => {
      const r = await step(`read ${name}`, verb, body);
      answers[name] = r.ok === true ? r : null;
      return r;
    };
    await read('trialBalance', 'trial_balance', { ...ws, periodStart: `${today.slice(0, 4)}-01-01`, periodEnd: `${today.slice(0, 4)}-12-31` });
    await read('journal', 'list_journal', ws);
    await read('fieldDefs', 'list_field_defs', { ...ws, entityKind: 'contact' });
    await read('savedViews', 'list_saved_views', { ...ws, entityKind: 'contact' });
    await read('template', 'get_document_template', { ...ws, templateId });
    await read('bankStandards', 'list_bank_standards', ws);
    await read('automationRules', 'list_automation_rules', ws);
    await read('form', 'forms_get', { ...ws, entityKind: 'item' });
    await read('automationRuns', 'list_automation_runs', ws);
    await read('tasks', 'tasks_list', ws);
    await read('fieldValues', 'list_field_values', { ...ws, entityKind: 'contact', entityId: contactId });
    await read('preference', 'prefs_get', { ...ws, key: 'appearance.theme' });
    await read('configPackage', 'config_export', { ...ws, meta: { id: 'release-book', label: 'Release book' } });
    // keep what a person made; the release's built-in rows and its long descriptions stay out of the note
    if (answers.automationRules !== null) answers.automationRules = { rules: answers.automationRules.rules.filter((r) => !String(r.ruleId).startsWith('builtin:')) };
    if (answers.form !== null) answers.form = { workspace: answers.form.form?.workspace ?? null };
    if (answers.preference !== null) {
      const value = answers.preference.pref?.value ?? null;
      if (value !== 'dark') throw new Error(`the release did not read back the preference it stored: ${JSON.stringify(answers.preference)}`);
      answers.preference = { value };
    }

    // the settings as the release resolves them at the end: every value of the untouched company, and
    // for the other two the keys the release itself reports as stored (a value equal to the default stores nothing)
    const settingsOf = async (workspaceId) => {
      const r = await post('settings_list', { workspaceId });
      if (r.ok !== true) throw new Error('settings_list was refused at the end');
      return r.settings;
    };
    const storedOf = (list) => Object.fromEntries(list.filter((s) => s.overridden === true).map((s) => [s.key, s.value]));
    const plainSettings = await settingsOf(plain);
    if (plainSettings.some((s) => s.overridden === true)) throw new Error('the untouched company stores a setting');
    const settings = {
      plain: Object.fromEntries(plainSettings.map((s) => [s.key, s.value])),
      demoStored: storedOf(await settingsOf(demo)),
      everythingStored: storedOf(await settingsOf(everything)),
    };
    for (const [key, value] of Object.entries(chosen)) {
      if (JSON.stringify(settings.demoStored[key]) !== JSON.stringify(value)) throw new Error(`the release did not store ${key} as chosen`);
    }

    // 4. stop the release, read the book it wrote
    server.kill('SIGTERM');
    for (let i = 0; i < 80 && !exited; i += 1) await sleep(250);
    if (!exited) throw new Error('the release did not stop on SIGTERM');
    server = undefined;

    const releaseRequire = createRequire(join(pkgDir, 'package.json'));
    const Database = releaseRequire('better-sqlite3');
    // read-only: the builder never writes the book the release wrote
    const db = new Database(bookPath, { readonly: true });
    const generation = Number(db.pragma('user_version', { simple: true }));
    const sql = dumpBook(db);
    const digest = bookDigest(db);
    const counts = {
      journalEntries: db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n,
      journalLines: db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n,
      storedSettings: db.prepare('SELECT COUNT(*) AS n FROM workspace_setting').get().n,
    };
    db.close();

    // the export is the book: rebuild it in memory and compare
    const rebuilt = new Database(':memory:');
    restoreBook(rebuilt, sql);
    const rebuiltDigest = bookDigest(rebuilt);
    rebuilt.close();
    if (rebuiltDigest !== digest) throw new Error('the SQL export does not rebuild the book the release wrote (digest differs)');

    // nothing of this computer, nothing secret
    const banned = [userInfo().username, hostname(), homedir(), work, tmpdir(), studioKey].filter((s) => typeof s === 'string' && s.length >= 4);
    const answersText = JSON.stringify({ answers, settings });
    for (const needle of banned) {
      if (sql.includes(needle) || answersText.includes(needle)) throw new Error('the book names this computer or carries the Studio key: nothing written');
    }

    mkdirSync(OUT_DIR, { recursive: true });
    const gz = gzipSync(Buffer.from(sql, 'utf8'), { level: 9 });
    writeFileSync(join(OUT_DIR, `${RELEASE}.sql.gz`), gz);
    const note = {
      release: RELEASE,
      npmIntegrity: integrity,
      builtOn: today,
      builtBy: 'scripts/upgrade/build-release-book.mjs',
      schemaGeneration: generation,
      bookDigest: digest,
      sqlSha256: createHash('sha256').update(sql, 'utf8').digest('hex'),
      counts,
      workspaces: { demo, plain, everything },
      ids: { contactId, templateId, viewId: view.savedView?.viewId ?? view.viewId ?? null, bankAccountId, bankRuleId: bankRule?.id ?? null, automationRuleId: automation.rule?.ruleId ?? automation.ruleId ?? null },
      offDefaultRefused,
      steps,
      settings,
      answers,
    };
    writeFileSync(join(OUT_DIR, `${RELEASE}.json`), `${JSON.stringify(note, null, 1)}\n`);
    log(`generation ${generation}, ${counts.journalEntries} entries, ${Object.keys(settings.demoStored).length} + ${Object.keys(settings.everythingStored).length} stored settings`);
    log(`wrote ${RELEASE}.sql.gz (${gz.length} bytes) and ${RELEASE}.json to ${OUT_DIR}`);
    const skipped = steps.filter((s) => s.ok !== true);
    if (skipped.length > 0) log(`skipped: ${skipped.map((s) => `${s.step} (${s.skipped})`).join('; ')}`);
  } finally {
    if (server !== undefined) server.kill('SIGKILL');
    if (KEEP) log(`kept ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`[release-book ${RELEASE}] FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
