// @ts-check
/**
 * WHAT TILL MAY SAY ABOUT A LOCKED PERIOD (D327).
 *
 * A filed VAT return locks what touches VAT and nothing else, and that cannot be lifted; a person's own lock comes off; a
 * closed year takes nothing. One refusal, `period_locked`, stands for all three. So a sentence for it says that the period
 * is locked and nothing was posted, gives no advice a filing makes impossible («unlock it first») and claims nothing about
 * every booking. Four critics in a row found a text that still told the old rule, the last one in `src/`, where nobody had
 * looked. This reads every place such a text lives in: the message files of the Studio in both languages, every string of
 * `src/` (tool texts, consequence sentences, settings, reasons of a refusal) and the public docs. Which key a text stands
 * under matters for the refusals alone.
 *
 * It knows the sentences that were wrong once (`OLD`), each has to stay caught. It cannot know a new way to be wrong.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import ts from 'typescript';

import { cleanGitEnv } from '../lib/git-env.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const tracked = (/** @type {string[]} */ ...paths) => execFileSync('git', ['ls-files', '--', ...paths], { cwd: ROOT, encoding: 'utf8', env: cleanGitEnv() }).split('\n').filter((f) => f !== '');
const read = (/** @type {string} */ file) => readFileSync(join(ROOT, file), 'utf8');

/** @typedef {{ file: string, key: string, text: string }} Text */

/** The one help text that explains the rule: «Abschluss», the page the periods live on. */
const EXPLAINS = 'help.Closing.body';

/** Shown only after the page has asked which lock it is: true there, and the page's own test holds the choice. */
const CHOSEN_BY_LOCK = ['bankInbox.error.periodLocked.body', 'bankInbox.error.periodSealed.body'];

/** Still wrong, by name: the bank engine belongs to another lane. */
const OPEN = ['src/core/banking/bankBooking.ts'];

/** A refusal's own sentence, by its key in a message file. */
const LOCK_KEY = /period_?(?:is_?)?(?:locked|sealed|filed)/i;
const REFUSAL_SAYS_TOO_MUCH = [
  /nichts mehr|nichts hinein|(?:ö|Ö)ffne (?:den|die) (?:Monat|Periode)|wieder (?:offen|öffnen)|[Ee]ntsperr|wird nichts gebucht/,
  /[Nn]othing (?:more|can be|is (?:posted|booked))|\b(?:[Rr]e)?open the (?:month|period)|\b[Rr]eopen it|open again|[Uu]nlock/,
];

/** Wrong wherever it stands. */
const WRONG = [
  /(?:MWST|Abrechnung)[^.]*bleibt (?:er|sie|es) zu/,
  /\b[Ww]as MWST (?:oder Umsatz )?betrifft/,
  /solange er nicht zusätzlich gesperrt/,
  /[Ee]ntsperre sie zuerst|Entsperren geht nur/,
  /keine Buchungen mehr dazukommen/,
  /VAT return is filed[^.]*stays shut/,
  /\b(?:[Nn]othing|[Ee]verything)\b[^.]* touches VAT/,
  /unless it has been locked/,
  /[Uu]nlocks? it first|Unlocking is only possible/,
  /[Nn]o further entries can be added/,
  /hard-sealed month refuses/,
  /waits for period reopen/,
  /lässt sich die Zeile noch buchen|the line can still be booked/,
  /\b[Nn]ur [^.]*buchen hier noch|\b[Oo]nly [^.]*still books? here/,
];
/** Bookings are possible again: not those a filed return locks. */
const OPENS = /Buchungen[^.]*wieder möglich|bookings into it are accepted again/;
const NAMES_FILING = /eingereicht|\bfiled\b/;
/** The three kinds of line a filed return locks: whoever lists them names the payments, the settlement, the year close and the Delkredere as well. */
const KINDS = [/[Ss]teuercode|tax code/, /MWST-(?:Konto|Konten)|VAT accounts?\b/, /Umsatzk(?:onto|onten)|turnover accounts?\b/];
const LOCKS = /gesperrt|sperrt|nicht mehr an|nehmen[^.]*keine|\block(?:s|ed)?\b|refuse|takes? no/;
const PAYMENTS = /vereinnahmt|payments received/;
const STILL_BOOK = [/Saldierung|settlement/, /Jahresabschluss|year close|close_year|closing entries of the year|Abschlussbuchungen des Jahres/, /Delkredere|allowance for doubtful/];

/** Why a text is wrong, or null. @param {string} text @param {string} [key] */
function fault(text, key = '') {
  if (LOCK_KEY.test(key) && REFUSAL_SAYS_TOO_MUCH.some((p) => p.test(text))) return 'a refusal that promises an unlocking or claims that nothing at all is booked';
  if (WRONG.some((p) => p.test(text))) return 'the old rule';
  if (OPENS.test(text) && /Monat|Periode|month|period/.test(text) && !NAMES_FILING.test(text)) return 'bookings are possible again, without the filed return';
  if (LOCKS.test(text) && KINDS.every((p) => p.test(text)) && !(PAYMENTS.test(text) && STILL_BOOK.every((p) => p.test(text)))) return 'the three kinds of line without the payments or without what still books there';
  return null;
}

/** @param {unknown} node @param {string} at @returns {[string, string][]} */
function flatten(node, at = '') {
  if (typeof node === 'string') return [[at, node]];
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([k, v]) => flatten(v, at === '' ? k : `${at}.${k}`));
}

/** @returns {Text[]} */
const messages = () =>
  tracked('app/src/**/messages.*.json', 'app/src/i18n/de-CH.json', 'app/src/i18n/en.json').flatMap((file) =>
    flatten(JSON.parse(read(file))).map(([key, text]) => ({ file, key, text })));

/** A string and what is added to it with `+`, as one text; a value inside a template reads as `…`. @param {ts.Node} n @returns {string | null} */
function textOf(n) {
  if (ts.isStringLiteralLike(n)) return n.text;
  if (ts.isTemplateExpression(n)) return n.head.text + n.templateSpans.map((s) => `…${s.literal.text}`).join('');
  if (ts.isParenthesizedExpression(n)) return textOf(n.expression);
  if (!ts.isBinaryExpression(n) || n.operatorToken.kind !== ts.SyntaxKind.PlusToken) return null;
  const parts = [textOf(n.left), textOf(n.right)];
  return parts.every((p) => p === null) ? null : parts.map((p) => p ?? '…').join('');
}

/** @returns {Text[]} */
function engineTexts() {
  /** @type {Text[]} */
  const out = [];
  for (const file of tracked('src/**/*.ts')) {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    /** @param {ts.Node} n */
    const visit = (n) => {
      const text = textOf(n);
      if (text !== null) out.push({ file, key: `${file}:${source.getLineAndCharacterOfPosition(n.getStart()).line + 1}`, text });
      // A template's own values can hold sentences too; the parts of a sum are read already.
      if (text === null || ts.isTemplateExpression(n)) ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return out;
}

/** The public docs, paragraph by paragraph. @returns {Text[]} */
const docs = () =>
  tracked('site-docs/**/*.mdx').flatMap((file) =>
    read(file).split(/\n(?:\s*\n|- )/).map((p) => ({ file, key: file, text: p.replace(/\s+/g, ' ') })));

const open = (/** @type {Text} */ t) => OPEN.find((o) => o === t.key || o === t.file);

test('no text says more about a locked period than the engine does', () => {
  const all = [...messages(), ...engineTexts(), ...docs()];
  assert.ok(all.length > 20_000, `only ${all.length} texts were read`);
  const wrong = all.filter((t) => !CHOSEN_BY_LOCK.includes(t.key) && fault(t.text, t.key) !== null);
  assert.deepEqual(wrong.filter((t) => open(t) === undefined).map((t) => `${t.file} ${t.key} (${fault(t.text, t.key)}): ${t.text}`), []);
  // An entry leaves the list with its repair.
  assert.deepEqual([...new Set(wrong.map(open).filter((o) => o !== undefined))].sort(), [...OPEN].sort());
});

test('one help text explains the rule, the others point to it', () => {
  const help = messages().filter((t) => t.key.startsWith('help.'));
  const explains = help.filter((t) => KINDS.every((p) => p.test(t.text)) || /ohne MWST[^.]*(?:gehen|geht) weiter|without VAT[^.]*still go in/.test(t.text));
  assert.deepEqual(explains.map((t) => t.key), [EXPLAINS, EXPLAINS]);
});

/** Every sentence that was wrong once, under its key where the key decides. @type {[string, string?][]} */
const OLD = [
  ['Die Periode ist gesperrt: dort kann nichts mehr gebucht werden.', 'attention.act.error.period_locked'],
  ['The period is locked: nothing can be posted there any more.', 'attention.act.error.period_locked'],
  ['Diese Periode ist gesperrt, es kann nichts hineingebucht werden.', 'assets.depreciationRun.error.period_locked'],
  ['Die Abgrenzung fällt in eine gesperrte Periode: der Abgang wird abgelehnt, bis sie wieder offen ist.', 'assets.disposal.warning.abgrenzung_period_locked'],
  ['Das gewählte Datum liegt in einer gesperrten Periode. Öffne die Periode wieder oder wähle ein anderes Datum.', 'errors.period_locked'],
  ['The chosen date falls in a locked period. Reopen the period or pick another date.', 'errors.period_locked'],
  ['Die Periode, zu der dieser Wareneingang gehört, ist gesperrt. Entsperre sie zuerst unter Abschluss.', 'goodsReceipt.errors.period_locked'],
  ['The target period is locked. The draft is kept and will be issued once the period is unlocked.', 'recurring.error.period_locked'],
  ['Die Zielperiode ist geschlossen, es wurde nichts gebucht. Zum Neubewerten wieder öffnen.', 'fx.periodLockedBody'],
  ['The target period is closed, so nothing was posted. Reopen it to revalue.', 'fx.periodLockedBody'],
  ['Periode {period} ist gesperrt. In einer gesperrten Periode wird nichts gebucht.', 'payment.error.period_locked'],
  ['Period {period} is locked. Nothing is posted in a locked period.', 'payment.error.period_locked'],
  ['Es können keine Buchungen mehr dazukommen. Die Zahlen unten werden neu berechnet.'],
  ['No further entries can be added. The figures below are recalculated.'],
  ['Die Sperre lässt sich hier nicht rückgängig machen. Entsperren geht nur unter Abschluss.'],
  ['The lock cannot be undone here. Unlocking is only possible under Closing.'],
  ['Was MWST oder Umsatz betrifft, lässt sich hier nicht mehr buchen.'],
  ['Nothing that touches VAT or turnover can be posted here any more.'],
  ['Buchungen mit Steuercode, auf einem MWST-Konto oder auf einem Umsatzkonto nimmt diese Periode nicht mehr an.'],
  ['This period takes no more entries with a tax code, on a VAT account or on a turnover account.'],
  ['Ohne MWST lässt sich die Zeile noch buchen, zum Beispiel ohne Steuercode auf ein Aufwandkonto.'],
  ['Without VAT the line can still be booked, for example with no tax code on an expense account.'],
  ['Nur die MWST-Saldierung und der Jahresabschluss buchen hier noch.'],
  ['Only the VAT settlement and the year close still book here.'],
  ['Nach der eingereichten MWST oder dem Jahresabschluss bleibt er zu.'],
  ['Once the VAT return is filed or the year is closed, it stays shut.'],
  ['Du kannst ihn wieder öffnen, solange er nicht zusätzlich gesperrt wurde.'],
  ['You can reopen it unless it has been locked for good since.'],
  ['Öffnet einen abgeschlossenen Monat wieder, sodass Buchungen darin wieder möglich sind.'],
  ['Reopens a closed month, so bookings into it are accepted again.'],
  ['Hält fest, dass du diese MWST-Periode eingereicht hast, und sperrt darin endgültig alles, was MWST betrifft.'],
  ['Records that you filed this MWST period and locks everything in it that touches VAT, for good.'],
  ['the filed months stay locked for everything that touches VAT.'],
  ['Reopen a soft-closed month (a hard-sealed month refuses).'],
  ['the months refuse every booking that touches VAT: a tax code, a VAT account, a turnover account. A booking without them still passes'],
  ['no act is possible while the period is locked: a person with the right to manage periods unlocks it first'],
];

test('every sentence that was wrong once is still caught', () => {
  assert.deepEqual(OLD.filter(([text, key]) => fault(text, key) === null), []);
});
