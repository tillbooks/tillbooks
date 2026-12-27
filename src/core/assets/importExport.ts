/**
 * D241, area 11 Anlagen (the owner's picks of 24.11.2026): the asset register's way in and way out.
 *
 *  - `assetReportExport` (an-rep-export, an-io-export): any asset report, the six H09 reads and the
 *    Swiss set in `reports.ts`, as a CSV or a PDF artifact. The figures come from the SAME read verb the
 *    Studio shows (one computation, two renderings, the A08 `exportStatement` rule), so the file can never
 *    disagree with the screen. Pure read: it renders bytes and hands them back, it writes nothing.
 *  - `assetImport` (an-io-import): the register of a previous program, taken over at a cutover date. A
 *    dry run by default (the plan and every row's errors, computed by running the real writes inside a
 *    transaction that is always rolled back), then `commit: true` creates each asset through `createAsset`
 *    (`master.ts`) and seats its opening balance through `assetOpeningBalance` (`ledger.ts`, D132).
 *
 * THE IMPORT IS THE MONEY PATH. Every opening is one balanced journal entry plus one append-only
 * `type='opening'` sub-ledger row, both written by the H07 verb, never by this file. The commit is ONE
 * transaction: a row that fails inside it rolls every row back, so a half-imported register cannot exist.
 * It is idempotent twice over: on the call's `idempotencyKey` (a replay answers the first result and posts
 * nothing), and per row (a row whose number is already in the register is `exists` and is skipped, so a
 * second import of the same file under a new key creates nothing). §H-TENANT: every lookup is scoped to
 * `ctx.workspaceId`; a category, location or account of another workspace is unknown here.
 *
 * CSV CONVENTION. The artifact is semicolon-separated with CRLF and a UTF-8 byte-order mark (the Studio's
 * `lib/csv.ts` rule, so a Swiss spreadsheet opens it with its umlauts), the header row carries the column
 * labels, amounts are CHF with two decimals and a point (`-1234.50`, no thousands separator, so it re-reads
 * in any locale), dates are ISO. The formula-lead defusing is the one of `reports/export.ts` (CWE-1236),
 * widened to leave a plain decimal amount alone exactly as that file leaves a plain integer alone.
 *
 * THE PDF is a third honest copy of the paginating Courier assembler (`reports/export.ts` explains why it
 * is not shared): landscape A4, the masthead on every page, "Seite k von n", every row placed on a page.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { createAsset } from './master.js';
import { assetOpeningBalance } from './ledger.js';
import { getSetting } from '../settings/settings.js';
import {
  assetRegisterReport,
  assetDepreciationForecast,
  assetDisposalSummary,
  assetAcquisitionSummary,
  assetNbvSummary,
  assetEndOfLifeList,
  assetScheduleReport,
  assetTaxScheduleReport,
  assetTaxAllowableReport,
  assetAnhangReport,
  assetInsuranceList,
} from './reports.js';
import { bookToday } from '../time/day.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// =====================================================================================================
// an-rep-export / an-io-export
// =====================================================================================================

/** The reports an export may name (§H-ENUM, single-sourced). */
export const ASSET_EXPORT_REPORTS = [
  'register',
  'forecast',
  'disposals',
  'acquisitions',
  'nbv',
  'end_of_life',
  'schedule',
  'tax_schedule',
  'tax_allowable',
  'anhang',
  'insurance',
] as const;
export type AssetExportReport = (typeof ASSET_EXPORT_REPORTS)[number];
export const ASSET_EXPORT_FORMATS = ['csv', 'pdf'] as const;

type ColType = 'text' | 'money' | 'int' | 'date' | 'bp' | 'bool';
interface Col {
  key: string;
  de: string;
  en: string;
  type: ColType;
}
type Row = Record<string, unknown>;
interface Table {
  title: { de: string; en: string };
  slug: string;
  columns: Col[];
  rows: Row[];
  /** A note for the masthead, e.g. the Anlagespiegel's reconciliation verdict. */
  note?: { de: string; en: string };
}

const c = (key: string, de: string, en: string, type: ColType = 'text'): Col => ({ key, de, en, type });

const arr = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((r): r is Row => r !== null && typeof r === 'object') : []);
const rec = (v: unknown): Row => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
const TOTAL = { de: 'Total', en: 'Total' };

/** Run the named read and shape it as one table. A refused read is returned unchanged. */
function tableFor(ctx: WorkspaceContext, report: AssetExportReport, params: Row, locale: 'de' | 'en'): Table | Result {
  const total = TOTAL[locale];
  switch (report) {
    case 'register': {
      // Every page, not the first: an export of the register is the whole register.
      const rows: Row[] = [];
      let cursor: string | undefined;
      let totals: Row = {};
      for (;;) {
        const res = assetRegisterReport(ctx, { ...params, limit: 5000, ...(cursor !== undefined ? { cursor } : {}) });
        if (!res.ok) return res;
        rows.push(...arr(res.rows));
        totals = rec(res.totals);
        if (typeof res.nextCursor !== 'string') break;
        cursor = res.nextCursor;
      }
      rows.push({ number: total, acquisitionCostRappen: totals.costRappen, accumulatedDeprRappen: totals.accumRappen, netBookValueRappen: totals.nbvRappen });
      return {
        title: { de: 'Anlagenverzeichnis', en: 'Fixed-asset register' },
        slug: 'anlagenverzeichnis',
        columns: [
          c('number', 'Nr.', 'No.'),
          c('name', 'Bezeichnung', 'Name'),
          c('categoryCode', 'Kategorie', 'Category'),
          c('status', 'Status', 'Status'),
          c('acquisitionDate', 'Anschaffung', 'Acquired', 'date'),
          c('method', 'Methode', 'Method'),
          c('usefulLifeMonths', 'Dauer (Mt.)', 'Life (mo.)', 'int'),
          c('acquisitionCostRappen', 'Anschaffungswert CHF', 'Cost CHF', 'money'),
          c('accumulatedDeprRappen', 'Kum. Abschreibung CHF', 'Accum. depr. CHF', 'money'),
          c('netBookValueRappen', 'Buchwert CHF', 'Book value CHF', 'money'),
          c('serialNumber', 'Seriennummer', 'Serial'),
        ],
        rows,
      };
    }
    case 'forecast': {
      const res = assetDepreciationForecast(ctx, params);
      if (!res.ok) return res;
      const rows = arr(res.periods);
      rows.push({ period: total, totalAmountRappen: res.totalProjectedRappen });
      return {
        title: { de: 'Abschreibungsprognose', en: 'Depreciation forecast' },
        slug: 'abschreibungsprognose',
        columns: [c('period', 'Periode', 'Period'), c('totalAmountRappen', 'Abschreibung CHF', 'Depreciation CHF', 'money')],
        rows,
      };
    }
    case 'disposals': {
      const res = assetDisposalSummary(ctx, params);
      if (!res.ok) return res;
      const t = rec(res.totals);
      const rows = arr(res.disposals);
      rows.push({ assetNumber: total, proceedsRappen: t.proceedsRappen, gainLossRappen: t.netGainLossRappen });
      return {
        title: { de: 'Anlagenabgänge', en: 'Disposals' },
        slug: 'anlagenabgaenge',
        columns: [
          c('assetNumber', 'Nr.', 'No.'),
          c('name', 'Bezeichnung', 'Name'),
          c('disposalDate', 'Datum', 'Date', 'date'),
          c('originalCostRappen', 'Anschaffungswert CHF', 'Cost CHF', 'money'),
          c('accumDeprAtDisposalRappen', 'Kum. Abschreibung CHF', 'Accum. depr. CHF', 'money'),
          c('nbvAtDisposalRappen', 'Buchwert CHF', 'Book value CHF', 'money'),
          c('proceedsRappen', 'Erlös CHF', 'Proceeds CHF', 'money'),
          c('gainLossRappen', 'Gewinn/Verlust CHF', 'Gain/loss CHF', 'money'),
        ],
        rows,
      };
    }
    case 'acquisitions': {
      const res = assetAcquisitionSummary(ctx, params);
      if (!res.ok) return res;
      const rows = arr(res.acquisitions);
      rows.push({ assetNumber: total, costRappen: rec(res.totals).costRappen });
      return {
        title: { de: 'Anlagenzugänge', en: 'Acquisitions' },
        slug: 'anlagenzugaenge',
        columns: [
          c('assetNumber', 'Nr.', 'No.'),
          c('name', 'Bezeichnung', 'Name'),
          c('acquisitionDate', 'Datum', 'Date', 'date'),
          c('categoryCode', 'Kategorie', 'Category'),
          c('glAssetAccountNumber', 'Konto', 'Account'),
          c('source', 'Quelle', 'Source'),
          c('costRappen', 'Betrag CHF', 'Amount CHF', 'money'),
        ],
        rows,
      };
    }
    case 'nbv': {
      const res = assetNbvSummary(ctx, { groupBy: 'category', ...params });
      if (!res.ok) return res;
      const g = rec(res.grandTotal);
      const rows = arr(res.groups);
      rows.push({ key: total, count: g.count, sumCostRappen: g.sumCostRappen, sumAccumRappen: g.sumAccumRappen, sumNbvRappen: g.sumNbvRappen });
      return {
        title: { de: 'Buchwerte nach Gruppe', en: 'Book values by group' },
        slug: 'buchwerte',
        columns: [
          c('key', 'Gruppe', 'Group'),
          c('count', 'Anzahl', 'Count', 'int'),
          c('sumCostRappen', 'Anschaffungswert CHF', 'Cost CHF', 'money'),
          c('sumAccumRappen', 'Kum. Abschreibung CHF', 'Accum. depr. CHF', 'money'),
          c('sumNbvRappen', 'Buchwert CHF', 'Book value CHF', 'money'),
        ],
        rows,
      };
    }
    case 'end_of_life': {
      const res = assetEndOfLifeList(ctx, params);
      if (!res.ok) return res;
      return {
        title: { de: 'Anlagen am Ende der Nutzungsdauer', en: 'Assets at end of life' },
        slug: 'nutzungsende',
        columns: [
          c('number', 'Nr.', 'No.'),
          c('name', 'Bezeichnung', 'Name'),
          c('categoryCode', 'Kategorie', 'Category'),
          c('netBookValueRappen', 'Buchwert CHF', 'Book value CHF', 'money'),
          c('remainingMonths', 'Restmonate', 'Months left', 'int'),
          c('nextDepreciationRappen', 'Nächste Abschreibung CHF', 'Next depr. CHF', 'money'),
        ],
        rows: arr(res.assets),
      };
    }
    case 'schedule': {
      const res = assetScheduleReport(ctx, params);
      if (!res.ok) return res;
      const rows = arr(res.categories);
      rows.push({ ...rec(res.total), categoryCode: total });
      return {
        title: { de: `Anlagespiegel ${String(res.fromDate)} bis ${String(res.toDate)}`, en: `Asset schedule ${String(res.fromDate)} to ${String(res.toDate)}` },
        slug: 'anlagespiegel',
        columns: [
          c('categoryCode', 'Klasse', 'Class'),
          c('categoryName', 'Bezeichnung', 'Name'),
          c('openingCostRappen', 'AW Anfang', 'Cost open', 'money'),
          c('additionsRappen', 'Zugänge', 'Additions', 'money'),
          c('disposalsCostRappen', 'Abgänge', 'Disposals', 'money'),
          c('otherCostRappen', 'Übrige', 'Other', 'money'),
          c('closingCostRappen', 'AW Ende', 'Cost close', 'money'),
          c('openingAccumRappen', 'KA Anfang', 'Accum. open', 'money'),
          c('depreciationRappen', 'Abschreibung', 'Depreciation', 'money'),
          c('accumTransferredInRappen', 'KA Übernahme', 'Accum. in', 'money'),
          c('accumOnDisposalsRappen', 'KA Abgänge', 'Accum. disp.', 'money'),
          c('otherAccumRappen', 'KA Übrige', 'Accum. other', 'money'),
          c('closingAccumRappen', 'KA Ende', 'Accum. close', 'money'),
          c('openingNbvRappen', 'BW Anfang', 'NBV open', 'money'),
          c('closingNbvRappen', 'BW Ende', 'NBV close', 'money'),
        ],
        rows,
        note:
          res.reconciles === true
            ? { de: 'Abstimmung: Anfang + Bewegungen = Ende, erfüllt. Beträge in CHF.', en: 'Check: opening + movements = closing, holds. Amounts in CHF.' }
            : { de: 'Abstimmung: NICHT erfüllt.', en: 'Check: does NOT hold.' },
      };
    }
    case 'tax_schedule': {
      const res = assetTaxScheduleReport(ctx, params);
      if (!res.ok) return res;
      const t = rec(res.totals);
      const rows = arr(res.assets);
      rows.push({ number: total, costRappen: t.costRappen, writtenOffRappen: t.writtenOffRappen, remainingRappen: t.remainingRappen });
      return {
        title: { de: `Sofortabschreibungen ${String(res.year)}`, en: `Immediate write-offs ${String(res.year)}` },
        slug: 'sofortabschreibungen',
        columns: [
          c('number', 'Nr.', 'No.'),
          c('name', 'Bezeichnung', 'Name'),
          c('categoryCode', 'Kategorie', 'Category'),
          c('acquisitionDate', 'Anschaffung', 'Acquired', 'date'),
          c('costRappen', 'Anschaffungswert CHF', 'Cost CHF', 'money'),
          c('writtenOffRappen', 'Abgeschrieben CHF', 'Written off CHF', 'money'),
          c('remainingRappen', 'Restwert CHF', 'Remaining CHF', 'money'),
        ],
        rows,
      };
    }
    case 'tax_allowable': {
      const res = assetTaxAllowableReport(ctx, params);
      if (!res.ok) return res;
      const t = rec(res.totals);
      const rows = arr(res.assets);
      rows.push({ number: total, maxAllowedRappen: t.maxAllowedRappen, bookedRappen: t.bookedRappen, impairmentRappen: t.impairmentRappen, excessRappen: t.excessRappen });
      return {
        title: { de: `Abschreibungen und ESTV-Maximum ${String(res.year)}`, en: `Depreciation and ESTV maximum ${String(res.year)}` },
        slug: 'estv-maximum',
        columns: [
          c('number', 'Nr.', 'No.'),
          c('name', 'Bezeichnung', 'Name'),
          c('categoryCode', 'Kategorie', 'Category'),
          c('basis', 'Basis', 'Basis'),
          c('basisRappen', 'Basis CHF', 'Basis CHF', 'money'),
          c('rateBp', 'Satz %', 'Rate %', 'bp'),
          c('monthsHeld', 'Monate', 'Months', 'int'),
          c('maxAllowedRappen', 'Maximum CHF', 'Maximum CHF', 'money'),
          c('bookedRappen', 'Gebucht CHF', 'Booked CHF', 'money'),
          c('impairmentRappen', 'Wertberichtigung CHF', 'Impairment CHF', 'money'),
          c('excessRappen', 'Stille Reserven CHF', 'Hidden reserves CHF', 'money'),
        ],
        rows,
        note: { de: 'Maximum nach ESTV-Merkblatt A 1995: Satz vom Buchwert, vom Anschaffungswert halbiert.', en: 'Maximum per ESTV Merkblatt A 1995: rate on book value, halved on cost.' },
      };
    }
    case 'anhang': {
      const res = assetAnhangReport(ctx, params);
      if (!res.ok) return res;
      const section = (label: string, block: Row, valueKey: string): Row[] =>
        arr(block.assets).map((a) => ({ section: label, ...a, value: a[valueKey] }));
      const pledged = rec(res.pledged);
      const retention = rec(res.retentionOfTitle);
      const leasing = rec(res.leasing);
      const L = locale === 'de'
        ? { p: 'Verpfändet (OR 959c Abs. 2 Ziff. 9)', r: 'Eigentumsvorbehalt (OR 959c Abs. 2 Ziff. 9)', l: 'Leasing (OR 959c Abs. 2 Ziff. 6)' }
        : { p: 'Pledged (CO 959c para. 2 no. 9)', r: 'Retention of title (CO 959c para. 2 no. 9)', l: 'Leasing (CO 959c para. 2 no. 6)' };
      const rows: Row[] = [
        ...section(L.p, pledged, 'bookValueRappen'),
        { section: L.p, number: total, value: pledged.totalBookValueRappen },
        ...section(L.r, retention, 'bookValueRappen'),
        { section: L.r, number: total, value: retention.totalBookValueRappen },
        ...section(L.l, leasing, 'leaseRemainingRappen'),
        { section: L.l, number: total, value: leasing.totalRemainingRappen },
      ];
      return {
        title: { de: `Anlagen im Anhang per ${String(res.asOf)}`, en: `Fixed assets in the notes as of ${String(res.asOf)}` },
        slug: 'anhang-anlagen',
        columns: [
          c('section', 'Position', 'Item'),
          c('number', 'Nr.', 'No.'),
          c('name', 'Bezeichnung', 'Name'),
          c('value', 'Betrag CHF', 'Amount CHF', 'money'),
          c('leaseEndDate', 'Leasingende', 'Lease end', 'date'),
          c('endsWithinTwelveMonths', 'Endet in 12 Mt.', 'Ends in 12 mo.', 'bool'),
        ],
        rows,
      };
    }
    case 'insurance': {
      const res = assetInsuranceList(ctx, params);
      if (!res.ok) return res;
      const rows: Row[] = [];
      for (const g of arr(res.locations)) rows.push(...arr(g.assets));
      rows.push({ number: total, insuranceValueRappen: rec(res.totals).insuredRappen });
      return {
        title: { de: 'Versicherungsliste', en: 'Insurance list' },
        slug: 'versicherungsliste',
        columns: [
          c('number', 'Nr.', 'No.'),
          c('name', 'Bezeichnung', 'Name'),
          c('categoryCode', 'Kategorie', 'Category'),
          c('locationName', 'Standort', 'Location'),
          c('insuranceValueRappen', 'Versicherungswert CHF', 'Insured value CHF', 'money'),
          c('netBookValueRappen', 'Buchwert CHF', 'Book value CHF', 'money'),
        ],
        rows,
      };
    }
  }
}

/** Rappen as CHF with two decimals and a point, no separator: `-1234.50`. Integer arithmetic only. */
export function chf(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(minor));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** The PDF's money: de-CH thousands with an apostrophe. */
function chfHuman(minor: number): string {
  const plain = chf(minor);
  const [int, dec] = plain.split('.');
  const neg = (int ?? '').startsWith('-');
  const digits = neg ? (int ?? '').slice(1) : (int ?? '');
  return `${neg ? '-' : ''}${digits.replace(/\B(?=(\d{3})+(?!\d))/g, "'")}.${dec ?? '00'}`;
}

function cellText(v: unknown, type: ColType, human: boolean, locale: 'de' | 'en'): string {
  if (v === null || v === undefined) return '';
  if (type === 'money' && typeof v === 'number') return human ? chfHuman(v) : chf(v);
  if (type === 'bp' && typeof v === 'number') {
    const s = (v / 100).toFixed(2).replace(/\.?(?<!0)0+$/, '');
    return s;
  }
  if (type === 'bool') return v === true ? (locale === 'de' ? 'ja' : 'yes') : v === false ? (locale === 'de' ? 'nein' : 'no') : '';
  return String(v);
}

const FORMULA_LEAD = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/** One CSV field: CWE-1236 defused (a formula lead gets an apostrophe), a plain amount left alone. */
function csvField(text: string): string {
  if (FORMULA_LEAD.test(text) && !PLAIN_NUMBER.test(text)) return `"'${text.replace(/"/g, '""')}"`;
  return /[";\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function renderCsv(t: Table, locale: 'de' | 'en'): Buffer {
  const lines = [t.columns.map((col) => csvField(col[locale])).join(';')];
  for (const r of t.rows) lines.push(t.columns.map((col) => csvField(cellText(r[col.key], col.type, false, locale))).join(';'));
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8')]);
}

// --- the paginating Courier PDF (landscape A4) -------------------------------------------------------

const PAGE_WIDTH = 842;
const PAGE_HEIGHT = 595;
const MARGIN = 30;
const FONT_SIZE = 7;
const LEADING = 10;
const FIRST_BASELINE = PAGE_HEIGHT - MARGIN - FONT_SIZE;
const BODY_FLOOR = MARGIN + 14;
const FOOTER_BASELINE = 24;
const ROWS_PER_PAGE = Math.floor((FIRST_BASELINE - BODY_FLOOR) / LEADING) + 1;
/** Courier is 0.6 em wide: the characters a line may carry across the printable width. */
const LINE_CHARS = Math.floor((PAGE_WIDTH - 2 * MARGIN) / (FONT_SIZE * 0.6));

function pdfText(text: string): string {
  return [...text]
    .map((ch) => (ch.charCodeAt(0) <= 0xff ? ch : '?'))
    .join('')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function textAt(x: number, y: number, text: string): string {
  return `BT /F1 ${FONT_SIZE} Tf 1 0 0 1 ${x} ${y} Tm (${pdfText(text)}) Tj ET`;
}

/** Lay the table out in fixed-width columns; a text column gives way first when the line is too long. */
function layout(t: Table, locale: 'de' | 'en'): { head: string; rows: string[] } {
  const cells = t.rows.map((r) => t.columns.map((col) => cellText(r[col.key], col.type, true, locale)));
  const widths = t.columns.map((col, i) => Math.max(col[locale].length, ...cells.map((row) => (row[i] ?? '').length)));
  const gap = 1;
  let over = widths.reduce((s, w) => s + w + gap, 0) - LINE_CHARS;
  // Shrink the widest text columns, never a figure, down to 8 characters each.
  while (over > 0) {
    let widest = -1;
    t.columns.forEach((col, i) => {
      if (col.type === 'text' && (widths[i] ?? 0) > 8 && (widest < 0 || (widths[i] ?? 0) > (widths[widest] ?? 0))) widest = i;
    });
    if (widest < 0) break;
    widths[widest] = (widths[widest] ?? 0) - 1;
    over -= 1;
  }
  const fit = (s: string, w: number, right: boolean) => {
    const clipped = s.length > w ? `${s.slice(0, Math.max(1, w - 1))}.` : s;
    return right ? clipped.padStart(w) : clipped.padEnd(w);
  };
  const right = (col: Col) => col.type === 'money' || col.type === 'int' || col.type === 'bp';
  const line = (vals: string[]) => t.columns.map((col, i) => fit(vals[i] ?? '', widths[i] ?? 0, right(col))).join(' ').trimEnd();
  return { head: line(t.columns.map((col) => col[locale])), rows: cells.map(line) };
}

function buildPdf(head: readonly string[], rows: readonly string[]): string {
  const bodyPerPage = Math.max(1, ROWS_PER_PAGE - head.length);
  const pages: string[][] = [];
  for (let i = 0; i < rows.length; i += bodyPerPage) pages.push(rows.slice(i, i + bodyPerPage));
  if (pages.length === 0) pages.push([]);
  const contents = pages.map((page, index) => {
    const lines = [...head, ...page].map((row, i) => textAt(MARGIN, FIRST_BASELINE - i * LEADING, row));
    lines.push(textAt(MARGIN, FOOTER_BASELINE, `Seite ${index + 1} von ${pages.length}`));
    return lines.join('\n');
  });
  const pageObjectId = (index: number) => 4 + index * 2;
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageObjectId(i)} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>',
  ];
  contents.forEach((content, index) => {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageObjectId(index) + 1} 0 R >>`,
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    );
  });
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefStart = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return pdf;
}

function renderPdf(ctx: WorkspaceContext, t: Table, locale: 'de' | 'en'): Buffer {
  const ws = ctx.store.db.prepare('SELECT name FROM workspace WHERE id = ?').get(ctx.workspaceId) as { name?: string } | undefined;
  const { head, rows } = layout(t, locale);
  const masthead = [t.title[locale], `${ws?.name ?? ''}  ${bookToday(ctx)}`];
  if (t.note !== undefined) masthead.push(t.note[locale]);
  masthead.push('', head, '-'.repeat(Math.min(LINE_CHARS, Math.max(head.length, 20))));
  return Buffer.from(buildPdf(masthead, rows), 'latin1');
}

export interface AssetReportExportInput {
  report?: string;
  format?: string;
  params?: Record<string, unknown>;
  locale?: string;
}

/**
 * an-rep-export + an-io-export: render any asset report as a CSV or PDF artifact
 * (`{ artifact: { report, format, filename, mediaType, byteLength, base64, rowCount } }`). The report's
 * own inputs ride in `params` and its own refusals (a bad range, `report_disabled`) come back unchanged:
 * a file is never made for a report that could not be computed. Pure read.
 */
export function assetReportExport(ctx: WorkspaceContext, input: AssetReportExportInput = {}): Result {
  if (typeof input.report !== 'string' || !(ASSET_EXPORT_REPORTS as readonly string[]).includes(input.report)) {
    return err('invalid_input', { field: 'report', supported: ASSET_EXPORT_REPORTS });
  }
  if (typeof input.format !== 'string' || !(ASSET_EXPORT_FORMATS as readonly string[]).includes(input.format)) {
    return err('invalid_input', { field: 'format', supported: ASSET_EXPORT_FORMATS });
  }
  if (input.params !== undefined && (input.params === null || typeof input.params !== 'object' || Array.isArray(input.params))) {
    return err('invalid_input', { field: 'params' });
  }
  const locale: 'de' | 'en' = input.locale === 'en' ? 'en' : 'de';
  const table = tableFor(ctx, input.report as AssetExportReport, (input.params ?? {}) as Row, locale);
  if ('ok' in table) return table as Result;
  const buffer = input.format === 'csv' ? renderCsv(table, locale) : renderPdf(ctx, table, locale);
  return ok({
    artifact: {
      report: input.report,
      format: input.format,
      filename: `${table.slug}-${bookToday(ctx)}.${input.format}`,
      mediaType: input.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/pdf',
      byteLength: buffer.byteLength,
      base64: buffer.toString('base64'),
      rowCount: table.rows.length,
      ...(input.format === 'pdf' ? { pdfaProfile: null } : {}),
    },
  });
}

// =====================================================================================================
// an-io-import
// =====================================================================================================

/** One row of a register from a previous program. Amounts as integer Rappen, or as CHF text in the CSV. */
export interface AssetImportRow {
  number?: string;
  name?: string;
  categoryCode?: string;
  acquisitionDate?: string;
  costRappen?: number;
  accumulatedDeprRappen?: number;
  method?: string;
  usefulLifeMonths?: number;
  decliningRateBp?: number;
  location?: string;
}

export interface AssetImportInput {
  csv?: string;
  rows?: AssetImportRow[];
  cutoverDate?: string;
  offsetAccountId?: string;
  commit?: boolean;
  idempotencyKey?: string;
}

interface RowError {
  field: string;
  code: string;
  detail?: unknown;
}

interface PlannedRow {
  index: number;
  number: string;
  name: string;
  status: 'create' | 'exists' | 'error';
  errors: RowError[];
  categoryId?: string;
  acquisitionDate?: string;
  costRappen?: number;
  accumulatedDeprRappen?: number;
  method?: string;
  usefulLifeMonths?: number;
  decliningRateBp?: number;
  locationId?: string | null;
  existingAssetId?: string;
}

/** The method words a previous program writes, mapped to the H03 method keys. An unknown word is passed
 * through for `createAsset` to judge, so a registered method this map does not name still imports. */
const METHOD_ALIASES: Record<string, string> = {
  linear: 'straight_line',
  straight_line: 'straight_line',
  'straight-line': 'straight_line',
  degressiv: 'declining_balance',
  degressive: 'declining_balance',
  declining: 'declining_balance',
  declining_balance: 'declining_balance',
  keine: 'none',
  none: 'none',
  sofort: 'immediate',
  sofortabschreibung: 'immediate',
  immediate: 'immediate',
};

/** CSV header words (lower case, spaces and punctuation stripped) to the row fields. */
const HEADER_ALIASES: Record<string, keyof AssetImportRow | 'cost' | 'accum' | 'lifeYears' | 'ratePct'> = {
  number: 'number',
  nummer: 'number',
  nr: 'number',
  anlagenr: 'number',
  name: 'name',
  bezeichnung: 'name',
  category: 'categoryCode',
  categorycode: 'categoryCode',
  kategorie: 'categoryCode',
  klasse: 'categoryCode',
  acquisitiondate: 'acquisitionDate',
  anschaffungsdatum: 'acquisitionDate',
  anschaffung: 'acquisitionDate',
  datum: 'acquisitionDate',
  cost: 'cost',
  anschaffungswert: 'cost',
  kosten: 'cost',
  costrappen: 'costRappen',
  accumulateddepreciation: 'accum',
  accumulated: 'accum',
  kumulierteabschreibung: 'accum',
  kumulierteabschreibungen: 'accum',
  abschreibungen: 'accum',
  accumulateddeprrappen: 'accumulatedDeprRappen',
  method: 'method',
  methode: 'method',
  usefullifemonths: 'usefulLifeMonths',
  nutzungsdauermonate: 'usefulLifeMonths',
  life: 'lifeYears',
  lifeyears: 'lifeYears',
  nutzungsdauer: 'lifeYears',
  nutzungsdauerjahre: 'lifeYears',
  rate: 'ratePct',
  satz: 'ratePct',
  ratepct: 'ratePct',
  decliningratebp: 'decliningRateBp',
  location: 'location',
  standort: 'location',
};

/** CHF text to integer Rappen, by string arithmetic (never a float): `12'500.50`, `12500,5`, `CHF 900`. */
export function parseChf(text: string): number | null {
  let s = text.replace(/chf/i, '').replace(/[\s'’]/g, '');
  if (s.length === 0) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  const decPos = Math.max(lastDot, lastComma);
  if (decPos >= 0 && s.length - decPos - 1 <= 2) {
    s = `${s.slice(0, decPos).replace(/[.,]/g, '')}.${s.slice(decPos + 1)}`;
  } else {
    s = s.replace(/[.,]/g, '');
  }
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (m === null) return null;
  const frac = (m[3] ?? '').padEnd(2, '0');
  const v = Number(m[2]) * 100 + Number(frac);
  return m[1] === '-' ? -v : v;
}

/** An ISO date, or a Swiss `31.12.2019` turned ISO; anything else is null. */
function parseDate(text: string): string | null {
  const t = text.trim();
  if (ISO_DATE.test(t)) return t;
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(t);
  return m === null ? null : `${m[3]}-${(m[2] ?? '').padStart(2, '0')}-${(m[1] ?? '').padStart(2, '0')}`;
}

/** Split one CSV line on the delimiter, honouring double quotes. */
function splitCsvLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] as string;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

/** Parse the CSV into rows. The delimiter is the header's own (`;`, `,` or a tab). A column the map does
 * not know is ignored, so a previous program's extra columns do not block the import. */
export function parseImportCsv(csv: string): { rows: AssetImportRow[]; errors: { index: number; errors: RowError[] }[] } | Result {
  const lines = csv.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const header = lines[0];
  if (header === undefined) return err('invalid_input', { field: 'csv', reason: 'empty' });
  const delim = header.includes(';') ? ';' : header.includes('\t') ? '\t' : ',';
  const keys = splitCsvLine(header, delim).map(headerField);
  const rows: AssetImportRow[] = [];
  const errors: { index: number; errors: RowError[] }[] = [];
  lines.slice(1).forEach((line, index) => {
    const cells = splitCsvLine(line, delim);
    const row: AssetImportRow = {};
    const rowErrors: RowError[] = [];
    keys.forEach((k, i) => assignCell(row, rowErrors, k, cells[i] ?? ''));
    rows.push(row);
    if (rowErrors.length > 0) errors.push({ index, errors: rowErrors });
  });
  return { rows, errors };
}

/** Whether a header word is one the register import reads (G09 `fixed_assets` admits it as a column-map target). */
export function isAssetImportHeader(h: string): boolean {
  return Object.hasOwn(HEADER_ALIASES, h.toLowerCase().replace(/[^a-z0-9äöü]/g, '').replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u'));
}

/** A header word (any case, spaces and punctuation) to the row field it carries, or undefined. */
function headerField(h: string): (typeof HEADER_ALIASES)[string] | undefined {
  return HEADER_ALIASES[h.toLowerCase().replace(/[^a-z0-9äöü]/g, '').replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u')];
}

/** Read one cell into the row by its field, exactly (CHF by string arithmetic, never a float). */
function assignCell(row: AssetImportRow, rowErrors: RowError[], k: (typeof HEADER_ALIASES)[string] | undefined, v: string): void {
  if (k === undefined || v === '') return;
  if (k === 'cost' || k === 'accum') {
    const r = parseChf(v);
    if (r === null) rowErrors.push({ field: k === 'cost' ? 'costRappen' : 'accumulatedDeprRappen', code: 'invalid_amount', detail: v });
    else if (k === 'cost') row.costRappen = r;
    else row.accumulatedDeprRappen = r;
  } else if (k === 'costRappen' || k === 'accumulatedDeprRappen' || k === 'usefulLifeMonths' || k === 'decliningRateBp') {
    const n = /^-?\d+$/.test(v) ? Number(v) : NaN;
    if (Number.isNaN(n)) rowErrors.push({ field: k, code: 'invalid_number', detail: v });
    else row[k] = n;
  } else if (k === 'lifeYears') {
    const m = /^(\d+)(?:[.,](\d))?$/.exec(v);
    if (m === null) rowErrors.push({ field: 'usefulLifeMonths', code: 'invalid_number', detail: v });
    else row.usefulLifeMonths = Number(m[1]) * 12 + Math.round((Number(m[2] ?? '0') * 12) / 10);
  } else if (k === 'ratePct') {
    const r = parseChf(v.replace('%', ''));
    if (r === null) rowErrors.push({ field: 'decliningRateBp', code: 'invalid_number', detail: v });
    else row.decliningRateBp = r; // percent with two decimals = basis points.
  } else if (k === 'acquisitionDate') {
    row.acquisitionDate = parseDate(v) ?? v;
  } else {
    (row as Record<string, unknown>)[k] = v;
  }
}

/**
 * Owner 02.12.2026 (G09 `fixed_assets`): read already-split records (header to cell, as the migration
 * harness's adapters deliver them) with THIS file's header words and cell rules, so an asset row has one
 * reading whether it arrives through `asset_import` or the Datenübernahme. The first header carrying a
 * field wins; a header the map does not know is ignored, as in `parseImportCsv`.
 */
export function assetImportRowsFromRecords(
  records: readonly Readonly<Record<string, string>>[],
): { rows: AssetImportRow[]; errors: { index: number; errors: RowError[] }[] } {
  const rows: AssetImportRow[] = [];
  const errors: { index: number; errors: RowError[] }[] = [];
  records.forEach((record, index) => {
    const row: AssetImportRow = {};
    const rowErrors: RowError[] = [];
    const seen = new Set<string>();
    for (const [header, value] of Object.entries(record)) {
      const k = headerField(header);
      if (k === undefined || seen.has(k) || value.trim() === '') continue;
      seen.add(k);
      assignCell(row, rowErrors, k, value.trim());
    }
    rows.push(row);
    if (rowErrors.length > 0) errors.push({ index, errors: rowErrors });
  });
  return { rows, errors };
}

/** Owner 02.12.2026 (G09 `fixed_assets`): H09's own row planner, for the Datenübernahme's classifier. */
export function planAssetImportRows(
  ctx: WorkspaceContext,
  rows: AssetImportRow[],
  cutoverDate: string,
  parseErrors: { index: number; errors: RowError[] }[],
): ReadonlyArray<Readonly<PlannedRow>> {
  return planRows(ctx, rows, cutoverDate, parseErrors);
}

export type { RowError as AssetImportRowError, PlannedRow as AssetImportPlannedRow };

/** Validate every row against the workspace (§H-TENANT lookups) without writing. */
function planRows(
  ctx: WorkspaceContext,
  rows: AssetImportRow[],
  cutoverDate: string,
  parseErrors: { index: number; errors: RowError[] }[],
): PlannedRow[] {
  const seen = new Set<string>();
  const findCategory = ctx.store.db.prepare(
    'SELECT id, active FROM asset_category WHERE workspace_id = ? AND lower(code) = lower(?) LIMIT 1',
  );
  const findAsset = ctx.store.db.prepare('SELECT id FROM asset WHERE workspace_id = ? AND lower(number) = lower(?) LIMIT 1');
  const findLocation = ctx.store.db.prepare(
    'SELECT id FROM asset_location WHERE workspace_id = ? AND active = 1 AND (lower(code) = lower(?) OR lower(name) = lower(?)) ORDER BY code LIMIT 1',
  );

  return rows.map((row, index) => {
    const errors: RowError[] = [...(parseErrors.find((e) => e.index === index)?.errors ?? [])];
    const number = typeof row.number === 'string' ? row.number.trim() : '';
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    const planned: PlannedRow = { index, number, name, status: 'create', errors };
    if (number.length === 0) errors.push({ field: 'number', code: 'required' });
    else if (number.length > 40) errors.push({ field: 'number', code: 'too_long' });
    else if (seen.has(number.toLowerCase())) errors.push({ field: 'number', code: 'duplicate_in_file' });
    if (number.length > 0) seen.add(number.toLowerCase());
    if (name.length === 0) errors.push({ field: 'name', code: 'required' });

    const cat = typeof row.categoryCode === 'string' && row.categoryCode.trim() !== ''
      ? (findCategory.get(ctx.workspaceId, row.categoryCode.trim()) as { id: string; active: number } | undefined)
      : undefined;
    if (cat === undefined) errors.push({ field: 'categoryCode', code: 'unknown_category', detail: row.categoryCode ?? null });
    else if (cat.active !== 1) errors.push({ field: 'categoryCode', code: 'category_archived', detail: row.categoryCode });
    else planned.categoryId = cat.id;

    const date = typeof row.acquisitionDate === 'string' ? row.acquisitionDate.trim() : '';
    if (!ISO_DATE.test(date)) errors.push({ field: 'acquisitionDate', code: 'invalid_date', detail: row.acquisitionDate ?? null });
    else if (date > cutoverDate) errors.push({ field: 'acquisitionDate', code: 'after_cutover', detail: date });
    else planned.acquisitionDate = date;

    const cost = row.costRappen;
    if (typeof cost !== 'number' || !Number.isInteger(cost) || cost <= 0) {
      if (!errors.some((e) => e.field === 'costRappen')) errors.push({ field: 'costRappen', code: 'invalid_cost', detail: cost ?? null });
    } else planned.costRappen = cost;
    const accum = row.accumulatedDeprRappen ?? 0;
    if (typeof accum !== 'number' || !Number.isInteger(accum) || accum < 0) {
      if (!errors.some((e) => e.field === 'accumulatedDeprRappen')) errors.push({ field: 'accumulatedDeprRappen', code: 'invalid_amount', detail: accum });
    } else if (typeof cost === 'number' && accum > cost) {
      errors.push({ field: 'accumulatedDeprRappen', code: 'exceeds_cost', detail: accum });
    } else planned.accumulatedDeprRappen = accum;

    if (typeof row.method === 'string' && row.method.trim() !== '') {
      const key = row.method.trim().toLowerCase();
      planned.method = METHOD_ALIASES[key] ?? key;
    }
    if (row.usefulLifeMonths !== undefined) {
      if (!Number.isInteger(row.usefulLifeMonths) || row.usefulLifeMonths <= 0) errors.push({ field: 'usefulLifeMonths', code: 'invalid_number' });
      else planned.usefulLifeMonths = row.usefulLifeMonths;
    }
    if (row.decliningRateBp !== undefined) {
      if (!Number.isInteger(row.decliningRateBp) || row.decliningRateBp < 0) errors.push({ field: 'decliningRateBp', code: 'invalid_number' });
      else planned.decliningRateBp = row.decliningRateBp;
    }

    planned.locationId = null;
    if (typeof row.location === 'string' && row.location.trim() !== '') {
      const loc = findLocation.get(ctx.workspaceId, row.location.trim(), row.location.trim()) as { id: string } | undefined;
      if (loc === undefined) errors.push({ field: 'location', code: 'unknown_location', detail: row.location });
      else planned.locationId = loc.id;
    }

    // Per-row idempotency: a number already in the register is taken over once, never twice.
    if (number.length > 0) {
      const existing = findAsset.get(ctx.workspaceId, number) as { id: string } | undefined;
      if (existing !== undefined) {
        planned.existingAssetId = existing.id;
        if (errors.length === 0) planned.status = 'exists';
      }
    }
    if (errors.length > 0) planned.status = 'error';
    return planned;
  });
}

/** Thrown inside the commit (or the dry run) to roll the whole import back with a structured cause. */
class ImportAbort {
  constructor(public readonly result: Result, public readonly index: number) {}
}

/** Write one planned row: create the asset, then seat its opening balance at the cutover date. Returns the
 * created ids or throws `ImportAbort` (which rolls the surrounding transaction back). */
function writeRow(
  ctx: WorkspaceContext,
  p: PlannedRow,
  cutoverDate: string,
  offsetAccountId: string | undefined,
  keyFor: (part: string) => string | undefined,
): { assetId: string; transactionId: string; journalEntryId: string } {
  const createKey = keyFor('create');
  const created = createAsset(ctx, {
    categoryId: p.categoryId as string,
    number: p.number,
    name: p.name,
    acquisitionDate: p.acquisitionDate as string,
    acquisitionCostRappen: p.costRappen as number,
    ...(p.method !== undefined ? { depreciationMethod: p.method } : {}),
    ...(p.usefulLifeMonths !== undefined ? { usefulLifeMonths: p.usefulLifeMonths } : {}),
    ...(p.decliningRateBp !== undefined ? { decliningRateBp: p.decliningRateBp } : {}),
    locationId: p.locationId ?? null,
    ...(createKey !== undefined ? { idempotencyKey: createKey } : {}),
  });
  if (!created.ok) throw new ImportAbort(created, p.index);
  const asset = created.asset as { id: string; number: string };
  // Trust nothing, our own derived key included: the asset that came back must be THIS row's.
  if (String(asset.number).toLowerCase() !== p.number.toLowerCase()) {
    throw new ImportAbort(err('idempotency_key_conflict', { number: p.number }), p.index);
  }
  const opened = assetOpeningBalance(ctx, {
    assetId: asset.id,
    date: cutoverDate,
    costRappen: p.costRappen as number,
    accumulatedDeprRappen: p.accumulatedDeprRappen ?? 0,
    ...(offsetAccountId !== undefined ? { offsetAccountId } : {}),
    // The opening re-dates the asset to the cutover; the previous program's purchase date stays readable.
    description: `Übernahme Anlage ${p.number}, angeschafft ${p.acquisitionDate as string}`,
    idempotencyKey: keyFor('open') ?? `asset_import_dry:${p.index}`,
  });
  if (!opened.ok) throw new ImportAbort(opened, p.index);
  const txn = opened.transaction as { id: string; journalEntryId: string };
  return { assetId: asset.id, transactionId: txn.id, journalEntryId: txn.journalEntryId };
}

function publishedRow(p: PlannedRow, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    index: p.index,
    number: p.number,
    name: p.name,
    status: p.status,
    errors: p.errors,
    ...(p.costRappen !== undefined ? { costRappen: p.costRappen } : {}),
    ...(p.accumulatedDeprRappen !== undefined ? { accumulatedDeprRappen: p.accumulatedDeprRappen } : {}),
    ...(p.existingAssetId !== undefined ? { assetId: p.existingAssetId } : {}),
    ...extra,
  };
}

/**
 * an-io-import: take over an existing register at a cutover date. Without `commit` (the default) it is a
 * DRY RUN: every row is validated, and the rows that pass are then written for real inside a transaction
 * that is always rolled back, so the plan carries the engine's own refusals (a locked period, a method the
 * registry does not know, an offset account that is not equity or a liability) and the totals a commit
 * would post, while nothing is kept. With `commit: true` and an `idempotencyKey`, a plan with any error row
 * is refused (`import_has_errors`, nothing written) unless `assets.import_error_rows` is `skip` (then the
 * error rows are listed and left out); every `create` row is created and opened in
 * ONE transaction. See the module header for the idempotency and tenancy rules.
 */
export function assetImport(ctx: WorkspaceContext, input: AssetImportInput = {}): Result {
  const commit = input.commit === true;
  if (commit) {
    if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
      return err('invalid_input', { field: 'idempotencyKey' });
    }
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'asset_import');
    if (replayed !== undefined) return replayed;
  }

  const cutoverDate = typeof input.cutoverDate === 'string' ? input.cutoverDate.trim() : '';
  if (!ISO_DATE.test(cutoverDate)) return err('invalid_input', { field: 'cutoverDate' });
  if (input.offsetAccountId !== undefined && (typeof input.offsetAccountId !== 'string' || input.offsetAccountId.length === 0)) {
    return err('invalid_input', { field: 'offsetAccountId' });
  }

  let rows: AssetImportRow[];
  let parseErrors: { index: number; errors: RowError[] }[] = [];
  if (typeof input.csv === 'string') {
    const parsed = parseImportCsv(input.csv);
    if ('ok' in parsed) return parsed as Result;
    rows = parsed.rows;
    parseErrors = parsed.errors;
  } else if (Array.isArray(input.rows)) {
    if (input.rows.some((r) => r === null || typeof r !== 'object' || Array.isArray(r))) return err('invalid_input', { field: 'rows' });
    rows = input.rows;
  } else {
    return err('invalid_input', { field: 'rows', reason: 'csv or rows required' });
  }
  if (rows.length === 0) return err('invalid_input', { field: 'rows', reason: 'empty' });
  if (rows.length > 5000) return err('invalid_input', { field: 'rows', reason: 'at most 5000 rows' });

  const plan = planRows(ctx, rows, cutoverDate, parseErrors);
  const toCreate = plan.filter((p) => p.status === 'create');

  if (!commit) {
    // The real writes, always rolled back: the engine judges each row the way the commit will.
    const dryRunKey = `asset_import_dry_run:${ctx.ids.next('imp')}`;
    for (const p of toCreate) {
      try {
        ctx.store.discardingChanges(() =>
          ctx.store.tx(() => {
            writeRow(ctx, p, cutoverDate, input.offsetAccountId, (part) => `${dryRunKey}:${p.index}:${part}`);
            throw new ImportAbort(err('dry_run', {}), p.index);
          }),
        );
      } catch (e) {
        if (!(e instanceof ImportAbort)) throw e;
        const refusal = e.result as { ok: boolean; error?: unknown };
        if (refusal.ok === false && refusal.error !== 'dry_run') {
          p.status = 'error';
          p.errors.push({ field: 'row', code: String(refusal.error), detail: e.result });
        }
      }
    }
    return ok(summary(plan, false));
  }

  // D172: `assets.import_error_rows` decides what a file with rows in error does. `refuse` (default): nothing
  // is written. `skip`: the good rows are taken over; the rows in error stay in the answer to fix and re-import.
  const errorRows = plan.filter((p) => p.status === 'error');
  if (errorRows.length > 0 && getSetting<string>(ctx, 'assets.import_error_rows') !== 'skip') {
    return err('import_has_errors', { rows: errorRows.map((p) => publishedRow(p)), setting: 'assets.import_error_rows' });
  }

  const key = input.idempotencyKey as string;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_import', () => {
      const written = new Map<number, Record<string, unknown>>();
      for (const p of toCreate) {
        const ids = writeRow(ctx, p, cutoverDate, input.offsetAccountId, (part) =>
          JSON.stringify(['asset_import', key, p.number.toLowerCase(), part]),
        );
        written.set(p.index, ids);
      }
      return ok(summary(plan, true, written));
    });
  } catch (e) {
    if (e instanceof ImportAbort) {
      const p = plan.find((x) => x.index === e.index);
      return err('import_row_failed', { index: e.index, number: p?.number ?? null, cause: e.result });
    }
    throw e;
  }
}

/**
 * The read twin of the dry run (`asset_import_check`): the same plan, never a commit, whatever the input
 * says. An agent seat can check a file without drafting a governed write, and the conformance gate proves
 * on the whole database that a check writes nothing.
 */
export function assetImportCheck(ctx: WorkspaceContext, input: AssetImportInput = {}): Result {
  const { commit: _ignored, idempotencyKey: _key, ...rest } = input;
  return assetImport(ctx, { ...rest, commit: false });
}

function summary(plan: PlannedRow[], committed: boolean, written?: Map<number, Record<string, unknown>>): Record<string, unknown> {
  const creating = plan.filter((p) => p.status === 'create');
  return {
    committed,
    rows: plan.map((p) => publishedRow(p, written?.get(p.index) ?? {})),
    totals: {
      rows: plan.length,
      create: creating.length,
      exists: plan.filter((p) => p.status === 'exists').length,
      error: plan.filter((p) => p.status === 'error').length,
      costRappen: creating.reduce((s, p) => s + (p.costRappen ?? 0), 0),
      accumulatedDeprRappen: creating.reduce((s, p) => s + (p.accumulatedDeprRappen ?? 0), 0),
      netBookValueRappen: creating.reduce((s, p) => s + (p.costRappen ?? 0) - (p.accumulatedDeprRappen ?? 0), 0),
    },
  };
}
