/**
 * D213 (R18 of the MCP-first audit): THE AGENT COOKBOOK AS DATA. Each recipe is the exact sequence of tool calls
 * an agent (and, where a step is a person's, the Studio) makes, with what each call answers. Two readers:
 *
 *   - `test/api/mcp-cookbook.test.mjs` runs every recipe against a temp book over `callTool`, the agent seat and
 *     the person seat, and asserts each step answers as written (runs, drafts a Vorschlag, or is refused with the
 *     named reason). It also holds the call blocks in `site-docs/mcp/cookbook/*.mdx` to `renderRecipeBlock`.
 *   - the generator that keeps the published docs current writes those call blocks into the pages.
 *
 * Every name, IBAN and amount is invented. The two IBANs are the SIX sample account and a made-up one whose bank
 * clearing number (00000) belongs to no bank.
 *
 * A value an earlier step answers (an id) is a `ref`: the page shows its label, the test resolves it from the
 * answers so far. A value too long to show (a camt.053 file) is `shown` as a label and passed whole.
 */

import { actionsForProfile } from '../../dist/api/mcp.js';
import { callToolExclusion } from '../../dist/api/batch-actions.js';
import { getAction } from '../../dist/api/registry.js';

/** The tools `till mcp` lists by default (the `essentials` profile). */
const LISTED = new Set(actionsForProfile('essentials').map((a) => a.name));

/**
 * How an agent on the default `essentials` profile reaches a tool: `listed` (in the tool list), `call_tool` (sent as
 * `call_tool { name, args }`), or `full` (listed only with `TILL_MCP_PROFILE=full`, because `call_tool` does not
 * dispatch it; `callToolExclusion` names why).
 */
export function routeOf(tool) {
  if (LISTED.has(tool)) return 'listed';
  const action = getAction(tool);
  if (action === undefined) throw new Error(`no tool ${tool}`);
  return callToolExclusion(action) === undefined ? 'call_tool' : 'full';
}

/** A value read from earlier answers. `pick(answers, world)` returns it; the page shows `<label>`. */
export function ref(label, pick) {
  return { $ref: label, pick };
}

/** A real value the page shows as `<label>`. */
export function shown(label, value) {
  return { $shown: label, value };
}

const isRef = (v) => v !== null && typeof v === 'object' && typeof v.$ref === 'string';
const isShown = (v) => v !== null && typeof v === 'object' && typeof v.$shown === 'string';

/** The arguments as the page prints them: every `ref` and `shown` as its `<label>`. */
export function printable(value) {
  if (isRef(value)) return `<${value.$ref}>`;
  if (isShown(value)) return `<${value.$shown}>`;
  if (Array.isArray(value)) return value.map(printable);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, printable(v)]));
  return value;
}

/** The arguments as the test passes them. */
export function resolved(value, answers, world) {
  if (isRef(value)) return value.pick(answers, world);
  if (isShown(value)) return value.value;
  if (Array.isArray(value)) return value.map((v) => resolved(v, answers, world));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolved(v, answers, world)]));
  return value;
}

// ------------------------------------------------------------------------------------------------------------
// Invented data
// ------------------------------------------------------------------------------------------------------------

/** The SIX sample IBAN, as the book's own bank account. */
export const BOOK_IBAN = 'CH9300762011623852957';
/** A made-up supplier IBAN: clearing number 00000 belongs to no bank; the check digits are valid. */
export const SUPPLIER_IBAN = 'CH8300000987654321000';

/** One camt.053 statement of the book's account: one debit line per amount, all from one supplier. */
export function camtStatement({ id, seq, days, amountsMinor, openingMinor, payee, payeeIban }) {
  const entries = amountsMinor
    .map((minor, i) => {
      const day = days[i];
      const iban = payeeIban === undefined ? '' : `<CdtrAcct><Id><IBAN>${payeeIban}</IBAN></Id></CdtrAcct>`;
      return `<Ntry><NtryRef>${id}-${i + 1}</NtryRef><Amt Ccy="CHF">${(minor / 100).toFixed(2)}</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${day}</Dt></BookgDt><ValDt><Dt>${day}</Dt></ValDt>
<NtryDtls><TxDtls><RltdPties><Cdtr><Pty><Nm>${payee}</Nm></Pty></Cdtr>${iban}</RltdPties></TxDtls></NtryDtls></Ntry>`;
    })
    .join('\n');
  const total = amountsMinor.reduce((a, b) => a + b, 0);
  const chf = (minor) => (minor / 100).toFixed(2);
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>${id}-msg</MsgId><CreDtTm>${days[days.length - 1]}T20:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${id}</Id><ElctrncSeqNb>${seq}</ElctrncSeqNb>
<FrToDt><FrDtTm>${days[0]}T00:00:00</FrDtTm><ToDtTm>${days[days.length - 1]}T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>${BOOK_IBAN}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">${chf(openingMinor)}</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">${chf(openingMinor - total)}</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
${entries}
</Stmt></BkToCstmrStmt></Document>`;
}

/** The invented shop's July settlement file: one sale, its fee, and the payout to the bank. */
export const SETTLEMENT_FILE = {
  schema: 'till-settlement/v1',
  source: { system: 'muster-shop', processor: 'zahlmuster' },
  period: { from: '2026-07-01', to: '2026-07-31' },
  currency: 'CHF',
  events: [
    {
      id: 'sale-1001',
      kind: 'sale',
      day: '2026-07-03',
      currency: 'CHF',
      amount: '216.20',
      net: '200.00',
      vat: { amount: '16.20' },
      document: { type: 'client_invoice', number: 'R-0001' },
      counterparty: 'Lena Beispiel',
      description: 'Kursbuchung',
      refs: { chargeId: 'ch_0001' },
    },
    {
      id: 'fee-1001',
      kind: 'processing_fee',
      day: '2026-07-03',
      currency: 'CHF',
      amount: '-6.49',
      net: '-6.49',
      vat: null,
      description: 'Gebühr zur Zahlung ch_0001',
      refs: { chargeId: 'ch_0001' },
    },
    {
      id: 'payout-0701',
      kind: 'bank_payout',
      day: '2026-07-10',
      currency: 'CHF',
      amount: '-209.71',
      net: '-209.71',
      vat: null,
      refs: { payoutId: 'po_0001' },
    },
  ],
};

const accountId = (answerName, number) => (answers) => {
  const list = answers[answerName]?.accounts ?? [];
  const row = list.find((a) => a.number === number);
  if (row === undefined) throw new Error(`no account ${number} in ${answerName}`);
  return row.id;
};
const actionIdOf = (name) => (answers) => {
  const id = answers[name]?.actionId;
  if (typeof id !== 'string') throw new Error(`step ${name} drafted no Vorschlag`);
  return id;
};

// ------------------------------------------------------------------------------------------------------------
// The recipes
// ------------------------------------------------------------------------------------------------------------

/**
 * A step: `who` (`agent` or `person`), `tool`, `args` (the call's input; `workspaceId` is added first), `expect`
 * (`runs`, `drafts` with its `family`, or `refused` with its `error` and, where the answer names one, its
 * `reason`), an optional `as` (the name later steps read the answer by), `answer` (fields the answer must carry,
 * checked by the test and named on the page) and `say` (one sentence for the page).
 *
 * `setup(world)` runs before the steps as the person, with plain calls: it is what the page's "Before you start"
 * says is in the book already. `tick` on a step marks the scheduler tick that `till up` runs on its own.
 */
export const RECIPES = [
  {
    page: 'connect-a-bank',
    setup: () => {},
    steps: [
      {
        who: 'agent',
        tool: 'list_accounts',
        args: {},
        expect: 'runs',
        as: 'chart',
        say: 'Find the ledger account the bank account books to, here 1020 Bankkonto.',
      },
      {
        who: 'agent',
        tool: 'create_bank_account',
        args: { name: 'Geschäftskonto', iban: BOOK_IBAN, ledgerAccountId: ref('id of account 1020 from list_accounts', accountId('chart', '1020')), idempotencyKey: 'bank-account-main' },
        expect: 'drafts',
        family: 'pay',
        as: 'accountDraft',
        say: 'Register the account against 1020.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from create_bank_account', actionIdOf('accountDraft')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person clicks Freigeben in the Studio (Agent > Vorschläge), which sends this call.',
      },
      {
        who: 'agent',
        tool: 'list_bank_accounts',
        args: {},
        expect: 'runs',
        as: 'bankAccounts',
        say: 'Read the new account id.',
      },
      {
        who: 'agent',
        tool: 'import_camt',
        args: {
          bankAccountId: ref('id from list_bank_accounts', (a) => a.bankAccounts.bankAccounts[0].id),
          xml: shown(
            'the camt.053 statement, as XML text',
            camtStatement({ id: 'STMT-2026-07-01', seq: 1, days: ['2026-07-01'], amountsMinor: [4200], openingMinor: 100000, payee: 'Velokurier Muster AG' }),
          ),
          idempotencyKey: 'camt-2026-07-01',
        },
        expect: 'drafts',
        family: 'pay',
        as: 'importDraft',
        say: 'Import the statement. Its lines reach the bank inbox once a person approves.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from import_camt', actionIdOf('importDraft')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person approves the import.',
      },
      {
        who: 'agent',
        tool: 'list_bank_inbox',
        args: { status: 'open' },
        expect: 'runs',
        answer: { total: 1 },
        say: 'The statement line is in the bank inbox, waiting to be booked.',
      },
      {
        who: 'agent',
        tool: 'explain_permission',
        args: { verb: 'bank_channel_connect', input: { confirm: true } },
        expect: 'runs',
        answer: { verdict: 'draft', dialCapability: 'pay' },
        say: 'Before it tries the EBICS channel, the agent asks what would happen: the call would only draft a Vorschlag in the pay family.',
      },
    ],
  },
  {
    page: 'import-a-settlement-file',
    setup: (w) => {
      w.person('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'setup-vat' });
      w.person('vat_seed_defaults', {});
    },
    steps: [
      {
        who: 'agent',
        tool: 'create_account',
        args: { number: '1095', name: 'Durchlaufkonto Zahlmuster', type: 'asset', idempotencyKey: 'account-1095' },
        expect: 'runs',
        say: 'The clearing account that mirrors the processor balance. Opening an account is not on the dial.',
      },
      {
        who: 'agent',
        tool: 'create_account',
        args: { number: '6940', name: 'Zahlungsgebühren', type: 'expense', idempotencyKey: 'account-6940' },
        expect: 'runs',
        say: 'The expense account for the processor fees.',
      },
      {
        who: 'agent',
        tool: 'list_accounts',
        args: {},
        expect: 'runs',
        as: 'chart',
        say: 'Read the account ids for the template.',
      },
      {
        who: 'agent',
        tool: 'validate_settlement',
        args: { settlement: SETTLEMENT_FILE },
        expect: 'runs',
        answer: { valid: true },
        say: 'Check the file with the reader itself. It writes nothing.',
      },
      {
        who: 'agent',
        tool: 'set_settlement_template',
        args: {
          system: 'muster-shop',
          processor: 'zahlmuster',
          clearingAccountId: ref('id of account 1095', accountId('chart', '1095')),
          kinds: {
            sale: { action: 'book', accountId: ref('id of account 3400', accountId('chart', '3400')), taxCode: 'UST81' },
            refund: { action: 'book', accountId: ref('id of account 3400', accountId('chart', '3400')), taxCode: 'UST81' },
            processing_fee: { action: 'book', accountId: ref('id of account 6940', accountId('chart', '6940')), taxCode: null },
            service_fee: { action: 'book', accountId: ref('id of account 6940', accountId('chart', '6940')), taxCode: null },
            third_party_payout: { action: 'skip' },
            third_party_payout_reversal: { action: 'skip' },
          },
          idempotencyKey: 'template-muster-shop',
        },
        expect: 'drafts',
        family: 'post',
        as: 'templateDraft',
        say: 'The booking template decides every account and tax code, so it waits for a person. Kinds left out take their defaults: payouts and reserves skip, other asks a person.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from set_settlement_template', actionIdOf('templateDraft')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person approves the template.',
      },
      {
        who: 'agent',
        tool: 'settlement_review',
        args: { settlement: SETTLEMENT_FILE, from: '2026-07-01', to: '2026-07-31' },
        expect: 'runs',
        as: 'review',
        say: 'The review runs the real import and rolls it back. Show the person what it would book, and keep its reviewSha256.',
      },
      {
        who: 'agent',
        tool: 'import_settlement',
        args: { settlement: SETTLEMENT_FILE, expectReviewSha256: ref('reviewSha256 from settlement_review', (a) => a.review.reviewSha256), idempotencyKey: 'settlement-2026-07' },
        expect: 'drafts',
        family: 'post',
        as: 'importDraft',
        say: 'The import is a Vorschlag. When it runs, it refuses review_stale and books nothing if the file or the template changed since the review.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from import_settlement', actionIdOf('importDraft')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person approves. The sale and the fee are booked; the payout skips, because the bank import books it.',
      },
      {
        who: 'agent',
        tool: 'set_settlement_source',
        args: { system: 'muster-shop', processor: 'zahlmuster', baseUrl: 'https://shop.example.ch', fromDate: '2026-07-01', feedToken: '<a token>', idempotencyKey: 'source-muster-shop' },
        expect: 'refused',
        error: 'secret_as_argument',
        say: 'To pull the same document as a feed, TILL needs the shop\'s feed token. An agent never passes a token as an argument.',
      },
      // D213 P4a: with feedTokenRef the agent's call is a Vorschlag under `post`, but set_settlement_source is not on
      // the essentials profile and call_tool refuses a verb with a secret argument, so the page shows no such step
      // (the essentials guard below). `test/api/d213-p4a-settlement-grant.test.mjs` holds the draft on the full profile.
    ],
  },
  {
    page: 'close-a-month',
    setup: (w) => {
      w.person('post_entry', {
        date: '2026-05-15',
        source: 'manual',
        description: 'Büromaterial Mai',
        idempotencyKey: 'setup-may',
        lines: [
          { account: w.accId('6500'), debit: 4200 },
          { account: w.accId('1020'), credit: 4200 },
        ],
      });
    },
    steps: [
      {
        who: 'agent',
        tool: 'checklist_start',
        args: { templateId: 'month_close', period: '2026-05', idempotencyKey: 'checklist-2026-05' },
        expect: 'runs',
        as: 'run',
        say: 'Start the month-end checklist. The checks the system can answer itself are already ticked.',
      },
      {
        who: 'agent',
        tool: 'checklist_get',
        args: { runId: ref('runId from checklist_start', (a) => a.run.runId) },
        expect: 'runs',
        say: 'Read the open items and work through them.',
      },
      {
        who: 'agent',
        tool: 'list_bank_inbox',
        args: { status: 'open' },
        expect: 'runs',
        say: 'Nothing of May may still wait in the bank inbox.',
      },
      {
        who: 'agent',
        tool: 'trial_balance',
        args: { periodStart: '2026-05-01', periodEnd: '2026-05-31' },
        expect: 'runs',
        say: 'Show the person the month in one table.',
      },
      {
        who: 'agent',
        tool: 'close_month',
        args: { period: '2026-05', idempotencyKey: 'close-2026-05' },
        expect: 'drafts',
        family: 'close-period',
        as: 'closeDraft',
        say: 'Propose the close.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from close_month', actionIdOf('closeDraft')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person approves. May gets a soft lock, which reopen_month lifts again.',
      },
      {
        who: 'agent',
        tool: 'list_period_locks',
        args: {},
        expect: 'runs',
        say: 'The lock is there.',
      },
      {
        who: 'agent',
        tool: 'post_entry',
        args: {
          date: '2026-05-20',
          source: 'agent',
          description: 'Nachtrag Mai',
          lines: [
            { account: ref('id of account 6500', (_a, w) => w.accId('6500')), debit: 1000 },
            { account: ref('id of account 1020', (_a, w) => w.accId('1020')), credit: 1000 },
          ],
          idempotencyKey: 'late-2026-05',
        },
        expect: 'refused',
        error: 'period_locked',
        say: 'A late booking into May is refused, not drafted. Book it into an open month or ask the person to reopen May.',
      },
    ],
  },
  {
    page: 'prepare-the-mwst',
    setup: (w) => {
      w.person('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST', idempotencyKey: 'setup-vat' });
      w.person('vat_seed_defaults', {});
      w.person('update_company_profile', { uid: 'CHE-123.456.788' });
      w.person('post_entry', {
        date: '2026-05-15',
        source: 'manual',
        description: 'Beratung Mai',
        idempotencyKey: 'setup-sale',
        lines: [
          { account: w.accId('1100'), debit: 108100 },
          { account: w.accId('3400'), credit: 100000, taxCode: 'UST81' },
          { account: w.accId('2200'), credit: 8100 },
        ],
      });
    },
    steps: [
      {
        who: 'agent',
        tool: 'vat_periods',
        args: { year: '2026' },
        expect: 'runs',
        say: 'Find the period and whether it is filed.',
      },
      {
        who: 'agent',
        tool: 'checklist_start',
        args: { templateId: 'vat_period', period: '2026-Q2', idempotencyKey: 'checklist-2026-q2' },
        expect: 'runs',
        say: 'The MWST-Periode checklist walks the period from open books to a filed, locked and paid return.',
      },
      {
        who: 'agent',
        tool: 'vat_return',
        args: { periodStart: '2026-04-01', periodEnd: '2026-06-30' },
        expect: 'runs',
        answer: { payableMinor: 8100 },
        say: 'The return, every line with the entries behind it. Go through its warnings with the person.',
      },
      {
        who: 'agent',
        tool: 'vat_export_ech0217',
        args: { periodStart: '2026-04-01', periodEnd: '2026-06-30' },
        expect: 'runs',
        say: 'The eCH-0217 file the person uploads in the ESTV ePortal. TILL sends nothing to the ESTV; filing is the person\'s act there.',
      },
      {
        who: 'agent',
        tool: 'vat_mark_filed',
        args: { period: '2026-Q2', idempotencyKey: 'filed-2026-q2' },
        expect: 'drafts',
        family: 'vat-file',
        reason: 'force_ask',
        as: 'filedDraft',
        say: 'Once the person has filed, record it. What the return locks in the three months stays locked for good. Bookings without VAT, such as depreciation, still go in until the year is closed. vat-file is a strong default, so the Vorschlag says force_ask.',
      },
      {
        who: 'agent',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from vat_mark_filed', actionIdOf('filedDraft')) },
        expect: 'refused',
        error: 'permission_denied',
        say: 'The agent cannot approve it: no grant is set, so deciding a Vorschlag is a person\'s right. Even with the grant, vat-file is never covered, and the owner\'s word skips it while vat-file is in agent.owner_word_excluded, as it is by default.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from vat_mark_filed', actionIdOf('filedDraft')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person approves with a click. April to June are now locked for good.',
      },
      {
        who: 'agent',
        tool: 'vat_settlement_preview',
        args: { period: '2026-Q2' },
        expect: 'runs',
        as: 'settlement',
        say: 'Preview the MWST-Saldierung: the balances on the VAT accounts move to the ESTV account. Keep its previewSha256.',
      },
      {
        who: 'agent',
        tool: 'vat_settlement_post',
        args: { period: '2026-Q2', expectPreviewSha256: ref('previewSha256 from vat_settlement_preview', (a) => a.settlement.previewSha256), idempotencyKey: 'settle-2026-q2' },
        expect: 'drafts',
        family: 'post',
        as: 'settleDraft',
        say: 'Booking it is a Vorschlag. With the digest, it books only what the preview showed.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from vat_settlement_post', actionIdOf('settleDraft')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person approves the booking.',
      },
    ],
  },
  {
    page: 'autobook',
    setup: (w) => {
      w.person('create_bank_account', { name: 'Geschäftskonto', iban: BOOK_IBAN, ledgerAccountId: w.accId('1020'), idempotencyKey: 'setup-bank' });
      const bankAccountId = w.person('list_bank_accounts', {}).bankAccounts[0].id;
      w.bankAccountId = bankAccountId;
      w.person('import_camt', {
        bankAccountId,
        xml: camtStatement({
          id: 'STMT-2026-03',
          seq: 1,
          days: ['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-23'],
          amountsMinor: [2100, 2200, 2300, 2400],
          openingMinor: 100000,
          payee: 'Papeterie Muster AG',
          payeeIban: SUPPLIER_IBAN,
        }),
        idempotencyKey: 'setup-camt-03',
      });
    },
    steps: [
      {
        who: 'agent',
        tool: 'list_bank_inbox',
        args: { status: 'open' },
        expect: 'runs',
        as: 'inbox',
        answer: { total: 4 },
        say: 'Four lines from the same supplier wait in the bank inbox.',
      },
      {
        who: 'agent',
        tool: 'set_bank_standard',
        args: {
          bankTxnId: ref('bankTxnId of the first line', (a) => a.inbox.lines[0].bankTxnId),
          accountId: ref('id of account 6500', (_a, w) => w.accId('6500')),
          taxCode: null,
          idempotencyKey: 'rule-papeterie',
        },
        expect: 'drafts',
        family: 'post',
        as: 'ruleDraft',
        say: 'Propose a Buchungsregel from one line: this supplier books to 6500.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from set_bank_standard', actionIdOf('ruleDraft')) },
        expect: 'runs',
        as: 'rule',
        answer: { status: 'executed' },
        say: 'The person approves the rule. From now on its lines carry the rule as their proposal.',
      },
      {
        who: 'agent',
        tool: 'book_bank_line',
        args: {
          bankTxnId: ref('bankTxnId of the second line', (a) => a.inbox.lines[1].bankTxnId),
          target: { kind: 'rule', standardId: ref('standard.id from the approval', (a) => a.rule.result.standard.id) },
          idempotencyKey: 'book-line-2',
        },
        expect: 'drafts',
        family: 'post',
        as: 'book2',
        say: 'Book the second line by the rule.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from book_bank_line', actionIdOf('book2')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person approves the booking unchanged. That counts as a clean use of the rule.',
      },
      {
        who: 'agent',
        tool: 'book_bank_line',
        args: {
          bankTxnId: ref('bankTxnId of the third line', (a) => a.inbox.lines[2].bankTxnId),
          target: { kind: 'rule', standardId: ref('standard.id from the approval', (a) => a.rule.result.standard.id) },
          idempotencyKey: 'book-line-3',
        },
        expect: 'drafts',
        family: 'post',
        as: 'book3',
        say: 'The same for the third line.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from book_bank_line', actionIdOf('book3')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'Approved unchanged.',
      },
      {
        who: 'agent',
        tool: 'book_bank_line',
        args: {
          bankTxnId: ref('bankTxnId of the fourth line', (a) => a.inbox.lines[3].bankTxnId),
          target: { kind: 'rule', standardId: ref('standard.id from the approval', (a) => a.rule.result.standard.id) },
          idempotencyKey: 'book-line-4',
        },
        expect: 'drafts',
        family: 'post',
        as: 'book4',
        say: 'And the fourth.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from book_bank_line', actionIdOf('book4')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'Approved unchanged.',
      },
      {
        who: 'person',
        tool: 'settings_set',
        args: { key: 'rules.autobook_offer_after', value: 3, reason: 'three clean bookings are enough for this supplier', idempotencyKey: 'offer-after-3' },
        expect: 'runs',
        say: 'TILL asks the person first how many clean uses a rule needs before it is offered. Until someone answers, no rule is offered. Here the answer is 3.',
      },
      {
        who: 'agent',
        tool: 'autobook_candidates',
        args: {},
        expect: 'runs',
        as: 'candidates',
        say: 'The rule has earned the offer: it is eligible, and the answer names the ceiling an automatic booking may not exceed.',
      },
      {
        who: 'agent',
        tool: 'grant_rule_autobook',
        args: { standardId: ref('standard.id of the rule', (a) => a.rule.result.standard.id), idempotencyKey: 'autobook-papeterie' },
        expect: 'refused',
        error: 'human_only',
        say: 'Switching a rule to book on its own is a person\'s act. An agent can neither do it nor propose it.',
      },
      {
        who: 'person',
        tool: 'grant_rule_autobook',
        args: { standardId: ref('standard.id of the rule', (a) => a.rule.result.standard.id), idempotencyKey: 'autobook-papeterie' },
        expect: 'runs',
        answer: { alreadyGranted: false },
        say: 'The person switches it on in the Studio (Buchungsregeln, "künftig automatisch").',
      },
      {
        who: 'agent',
        tool: 'import_camt',
        args: {
          bankAccountId: ref('id of the bank account', (_a, w) => w.bankAccountId),
          xml: shown(
            'the next camt.053 statement, as XML text',
            camtStatement({ id: 'STMT-2026-03-B', seq: 2, days: ['2026-03-30'], amountsMinor: [2500], openingMinor: 100000 - 9000, payee: 'Papeterie Muster AG', payeeIban: SUPPLIER_IBAN }),
          ),
          idempotencyKey: 'camt-2026-03-30',
        },
        expect: 'drafts',
        family: 'pay',
        as: 'nextImport',
        say: 'A new statement arrives with one more line from the supplier.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from import_camt', actionIdOf('nextImport')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person approves the import. The new line is not booked yet.',
        tick: true,
      },
      {
        who: 'agent',
        tool: 'autobook_digest',
        args: { date: shown('today, YYYY-MM-DD', '2026-07-16') },
        expect: 'runs',
        as: 'digest',
        say: 'Nobody calls a verb for the booking: while till up runs, its scheduler books the rule\'s new lines on its next tick, as the person who granted it. The digest lists what it booked today, and what it left for a person and why.',
      },
    ],
  },
  {
    page: 'review-and-reject-drafts',
    setup: () => {},
    steps: [
      ...['A', 'B', 'C'].map((k, i) => ({
        who: 'agent',
        tool: 'post_entry',
        args: {
          date: '2026-07-10',
          source: 'agent',
          description: i === 2 ? 'Velokurier Juli, zweite Fahrt' : 'Velokurier Juli',
          lines: [
            { account: ref('id of account 6500', (_a, w) => w.accId('6500')), debit: i === 2 ? 3100 : 4200 },
            { account: ref('id of account 1020', (_a, w) => w.accId('1020')), credit: i === 2 ? 3100 : 4200 },
          ],
          idempotencyKey: `courier-2026-07-${k.toLowerCase()}`,
        },
        expect: 'drafts',
        family: 'post',
        as: `draft${k}`,
        say: i === 0 ? 'The agent books a courier invoice.' : i === 1 ? 'Then the same invoice again, by mistake.' : 'And a second delivery the same day.',
      })),
      {
        who: 'agent',
        tool: 'list_drafted_actions',
        args: { status: 'pending' },
        expect: 'runs',
        say: 'The open Vorschläge, with their payloads and why each was drafted.',
      },
      {
        who: 'agent',
        tool: 'reject_drafted_action',
        args: { actionId: ref('actionId of the first draft', actionIdOf('draftA')), reason: 'doppelt erfasst' },
        expect: 'refused',
        error: 'permission_denied',
        say: 'Deciding a Vorschlag is a person\'s right. The refusal names the setting that would let the agent reject: agent.decide_proposals.',
      },
      {
        who: 'agent',
        tool: 'settings_set',
        args: { key: 'agent.decide_proposals', value: 'reject', reason: 'I clean up my own duplicates', idempotencyKey: 'ask-reject-grant' },
        expect: 'drafts',
        family: 'customize',
        reason: 'person_only',
        as: 'grantAsk',
        say: 'The agent may ask for the grant. Its call becomes a Vorschlag that only a person\'s click releases.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId from settings_set', actionIdOf('grantAsk')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person grants it.',
      },
      {
        who: 'agent',
        tool: 'reject_drafted_actions',
        args: { ids: [ref('actionId of the first draft', actionIdOf('draftA')), ref('actionId of the second draft', actionIdOf('draftB'))], reason: 'doppelt erfasst' },
        expect: 'runs',
        answer: { okCount: 2 },
        say: 'Now the agent rejects both copies in one call. Each is decided on its own and shows the person\'s grant.',
      },
      {
        who: 'agent',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId of the third draft', actionIdOf('draftC')) },
        expect: 'refused',
        error: 'permission_denied',
        say: 'Rejecting is all the grant covers. Approving would need decide, and even then only bank-line decisions and Buchungsregeln.',
      },
      {
        who: 'person',
        tool: 'approve_drafted_action',
        args: { actionId: ref('actionId of the third draft', actionIdOf('draftC')) },
        expect: 'runs',
        answer: { status: 'executed' },
        say: 'The person approves the booking that stays.',
      },
      {
        who: 'person',
        tool: 'settings_set',
        args: { key: 'agent.decide_proposals', value: 'off', reason: 'clean-up done', idempotencyKey: 'end-reject-grant' },
        expect: 'runs',
        say: 'The person can take the grant back at any time.',
      },
      {
        who: 'agent',
        tool: 'list_drafted_actions',
        args: { status: 'pending' },
        expect: 'runs',
        answer: { actions: [] },
        say: 'Nothing is left open.',
      },
    ],
  },
];

// ------------------------------------------------------------------------------------------------------------
// The page block
// ------------------------------------------------------------------------------------------------------------

/** The markers around a generated block in a page (MDX comments, so Mintlify renders nothing of them). */
export const blockStart = (name) => `{/* GENERATED:${name} START (generated from the server; do not edit) */}`;
export const blockEnd = (name) => `{/* GENERATED:${name} END */}`;

/** The text between a block's markers, without the newline after the start and before the end; null if absent. */
export function blockBetween(text, name) {
  const start = text.indexOf(blockStart(name));
  const end = text.indexOf(blockEnd(name));
  if (start === -1 || end === -1 || end < start) return null;
  return text.slice(start + blockStart(name).length, end).replace(/^\n/, '').replace(/\n$/, '');
}

function outcomeLine(step) {
  if (step.expect === 'runs') return 'Runs at once.';
  if (step.expect === 'drafts') {
    const reason = step.reason === undefined ? '' : ` (reason \`${step.reason}\`)`;
    return `Drafts a Vorschlag in the \`${step.family}\` family${reason}: it does nothing until it is approved.`;
  }
  return `Refused: \`${step.error}\`.`;
}

/** The call blocks of one recipe, as its page carries them between the GENERATED markers. */
export function renderRecipeBlock(recipe) {
  const out = [];
  const routes = new Set(recipe.steps.filter((s) => s.who === 'agent').map((s) => routeOf(s.tool)));
  const notes = ['`till mcp` lists the essentials tools by default.'];
  if (routes.has('call_tool')) notes.push('A step marked "through `call_tool`" is not in that list: the agent sends it as `call_tool { name, args }`, exactly as shown.');
  if (routes.has('full')) notes.push('A step marked "full profile" is listed only with `TILL_MCP_PROFILE=full`, because `call_tool` does not dispatch it.');
  notes.push('A person\'s step is the call the Studio sends when the person clicks.');
  out.push(notes.join(' '), '');
  recipe.steps.forEach((step, i) => {
    const route = step.who === 'agent' ? routeOf(step.tool) : null;
    const seat = route === null ? 'person' : route === 'listed' ? 'agent' : route === 'call_tool' ? 'agent, through `call_tool`' : 'agent, full profile';
    out.push(`### ${i + 1}. \`${step.tool}\` (${seat})`, '');
    out.push(`${step.say} ${outcomeLine(step)}`, '');
    const args = printable({ workspaceId: { $ref: 'workspaceId' }, ...step.args });
    const shownCall = route === 'call_tool' ? { name: step.tool, args } : args;
    out.push('```json', JSON.stringify(shownCall, null, 2), '```', '');
  });
  return out.join('\n').trimEnd();
}
