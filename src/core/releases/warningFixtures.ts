/**
 * O01 §2d: TWO CONDITIONS THAT ARE FIXTURES, for tests and for comparing the built screens with the page the owner
 * picked on 26.12.2026 (`docs/planning/artifacts/warning-report-options.html`, option «TILL repairs it by itself»).
 *
 * THEY ARE NO PART OF TILL'S LIST. `warningChecks.ts` carries the real conditions; these two are added only by
 * `injectWarningFixtures()`, which a test calls, and a TILL that was started with `TILL_WARNING_FIXTURES=1` for a
 * comparison (`releases-actions.ts`). A warning text names a condition and can add none, so no published text reaches
 * them in a TILL that was started the usual way: there the names answer «cannot tell», like every unknown name.
 *
 * EVERY FIGURE IS INVENTED and stands in this file: they read no book. They return the page's example exactly, so each
 * state of the page can be reached with the same words. What is shown is computed from the few figures below: the
 * difference of a return is the sum of its payments, «Richtig» is the figure in the return plus that difference, and the
 * line's sum is the sum of the rows.
 *
 *  - `fixture_vat_discount`: two VAT returns of 2026, one open and one filed, cash discount deducted twice.
 *  - `fixture_own_templates`: three document templates of the company's own; TILL cannot tell whether an invoice made
 *    from them carries a wrong reference, so it answers «cannot tell» with the templates to look at.
 */

import { injectWarningChecks, money, vatReturnName, vatReturnsAfter, vatReturnsTodo, vatReturnsTold, type Found, type Looking, type WarningCheck, type WarningRecord, type WarningTarget } from './warningChecks.js';

export const FIXTURE_VAT_DISCOUNT = 'fixture_vat_discount';
export const FIXTURE_OWN_TEMPLATES = 'fixture_own_templates';

/** The period, the figure in the return (minor units), the payments whose discount was deducted twice, the day it was filed. */
const RETURNS: readonly { label: string; nowMinor: number; paymentsMinor: readonly number[]; filedOn: string | null }[] = [
  { label: '2026-Q2', nowMinor: 457785, paymentsMinor: [18420, 1355], filedOn: null },
  { label: '2026-Q3', nowMinor: 379005, paymentsMinor: [9640, 3835], filedOn: '28.10.2026' },
];

/** A template of the company's own and how many invoices were made from it. */
const TEMPLATES: readonly { id: string; name: string; invoices: number }[] = [
  { id: 'logo', name: 'Rechnung mit Logo', invoices: 27 },
  { id: 'english', name: 'Rechnung Englisch', invoices: 9 },
  { id: 'akonto', name: 'Akonto', invoices: 5 },
];

const sumOf = (list: readonly number[]): number => list.reduce((a, b) => a + b, 0);

function vatDiscount(_ctx: unknown, looking: Looking): Found {
  const de = looking.locale !== 'en';
  const short = de ? 'zu wenig' : 'too little';
  const records: WarningRecord[] = RETURNS.map((r) => {
    const diff = sumOf(r.paymentsMinor);
    const filed = r.filedOn !== null;
    const route = `/mwst?period=${encodeURIComponent(r.label)}`;
    const toReturn: WarningTarget = { route, label: de ? 'Abrechnung öffnen' : 'Open the return' };
    const pairs = (nowMinor: number): { label: string; value: string }[] => [
      { label: de ? 'Jetzt in der Abrechnung' : 'In the return now', value: money(nowMinor, 'CHF') },
      { label: de ? 'Richtig' : 'Right', value: money(r.nowMinor + diff, 'CHF') },
      { label: de ? 'Skonto doppelt abgezogen' : 'Discount deducted twice', value: `${r.paymentsMinor.length} ${de ? 'Zahlungen' : 'payments'}, ${money(diff, 'CHF')}` },
      { label: de ? 'Stand' : 'State', value: filed ? `${de ? 'Eingereicht am' : 'Filed on'} ${r.filedOn}` : de ? 'Noch nicht eingereicht' : 'Not filed yet' },
    ];
    return {
      id: `vat:${r.label}`,
      name: vatReturnName(r.label, looking.locale),
      value: `${money(diff, 'CHF')} ${short}`,
      details: pairs(r.nowMinor),
      target: toReturn,
      // An open return is computed from the book, so it shows the right figure after the repair; a filed one stands as it was sent.
      after: filed
        ? { value: de ? 'Eingereicht, Korrektur nötig' : 'Filed, correction needed', needsYou: true, target: { route, label: de ? 'Korrekturabrechnung öffnen' : 'Open the correction return' } }
        : { value: de ? 'Neu gerechnet' : 'Computed again', needsYou: false, target: toReturn, details: pairs(r.nowMinor + diff) },
    };
  });
  const n = records.length;
  const filed = RETURNS.filter((r) => r.filedOn !== null);
  const open = n - filed.length;
  const total = `${money(sumOf(RETURNS.map((r) => sumOf(r.paymentsMinor))), 'CHF')}`;
  return {
    needs: 'read_vat',
    hits: n,
    records,
    hit: de ? `${n} MWST-Abrechnungen betroffen` : `${n} VAT returns affected`,
    sum: { value: total, word: short },
    told: vatReturnsTold(n, `${total} ${short}`, looking.locale),
    todo: vatReturnsTodo(open, filed.length, looking.repair, looking.locale),
    after: vatReturnsAfter(open, filed.length, money(sumOf(filed.map((r) => sumOf(r.paymentsMinor))), 'CHF'), looking.locale),
  };
}

function ownTemplates(_ctx: unknown, looking: Looking): Found {
  const de = looking.locale !== 'en';
  const v = looking.repair;
  const invoices = (k: number): string => (de ? `${k} ${k === 1 ? 'Rechnung' : 'Rechnungen'}` : `${k} ${k === 1 ? 'invoice' : 'invoices'}`);
  const target: WarningTarget = { route: '/documents', label: de ? 'Rechnungen öffnen' : 'Open the invoices' };
  const records: WarningRecord[] = TEMPLATES.map((tpl) => {
    const pairs = (checked: string): { label: string; value: string }[] => [
      { label: de ? 'Vorlage' : 'Template', value: tpl.name },
      { label: de ? 'Rechnungen daraus' : 'Invoices made from it', value: String(tpl.invoices) },
      { label: de ? 'Geprüft' : 'Checked', value: checked },
    ];
    return {
      id: `template:${tpl.id}`,
      name: tpl.name,
      value: invoices(tpl.invoices),
      details: pairs(de ? 'Noch nicht' : 'Not yet'),
      target,
      after: { value: invoices(tpl.invoices), needsYou: false, target, details: pairs(de ? 'Alle Referenzen richtig' : 'Every reference right') },
    };
  });
  const n = records.length;
  const all = sumOf(TEMPLATES.map((tpl) => tpl.invoices));
  return {
    needs: 'read_sales',
    hits: n,
    records,
    cannotTell: true,
    hit: de ? `${n} eigene Vorlagen zu prüfen` : `${n} templates of your own to check`,
    told: de
      ? `Du hast ${n} eigene Vorlagen mit zusammen ${invoices(all)}. Ob eine Referenz falsch ist, sehe ich erst mit ${v ?? 'der Korrektur'}.`
      : `You have ${n} templates of your own with ${invoices(all)} in all. Whether a reference is wrong I can only see with ${v ?? 'the repair'}.`,
    todo:
      v === null
        ? de
          ? 'TILL kann das nicht selbst erkennen. Die Korrektur ist in Arbeit.'
          : 'TILL cannot tell this by itself. The repair is being worked on.'
        : de
          ? `TILL kann das nicht selbst erkennen. ${v} behebt den Fehler und prüft die Rechnungen.`
          : `TILL cannot tell this by itself. ${v} repairs the error and checks the invoices.`,
    after: {
      done: de ? `${invoices(all)} geprüft, alle Referenzen richtig` : `${invoices(all)} checked, every reference right`,
      open: null,
      lead: de ? 'Rechnungen geprüft' : 'Invoices checked',
    },
  };
}

export const WARNING_FIXTURES: Readonly<Record<string, WarningCheck>> = {
  [FIXTURE_VAT_DISCOUNT]: vatDiscount,
  [FIXTURE_OWN_TEMPLATES]: ownTemplates,
};

/** Add the two fixtures to the conditions this process answers. A test, or a TILL started for a comparison. */
export function injectWarningFixtures(): void {
  injectWarningChecks(WARNING_FIXTURES);
}
