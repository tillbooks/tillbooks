/**
 * D346 (US-A11.35): the booking of a draft before it is issued. `issue_preview` runs the real issue and takes it back, so
 * what stands here is what will be booked. It reads the STORED draft, again for every version of it: a page with unsaved
 * input saves first. It always stands there (owner's pick of 24.12.2026); a company that sets
 * `documents.booking_before_issue` to `on_request` has it behind one icon, and nothing is read until that is pressed.
 */
import { useEffect, useState } from 'react';

import { useWorkspaceId } from '../../app/workspace';
import { IconButton } from '../../components/IconButton';
import { Skeleton } from '../../components/states';
import { formatDate, formatMoney, useT } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { invoiceErrorKey } from './invoice';
import { questionWords, questionsOf, type IssueQuestion } from './issueQuestions';
import { amountText } from './page/figures';
import { deviationWords } from './page/tell';
import { refusalWords } from './page/refusal';
import './EntryPreview.css';

interface PreviewLine {
  accountNumber: string | null;
  accountName: string | null;
  costCenterName: string | null;
  debit: number;
  credit: number;
  currency: string;
  /** The tax a row of turnover carries; the row of the VAT account itself carries none. */
  taxAmount?: number | null;
}
type Preview = {
  number: string | null;
  issueDate: string | null;
  entry: { lines: PreviewLine[] } | null;
  warnings: IssueQuestion[];
  refusals: Err[];
};

/** Whether the booking stands on the issue window or waits behind its icon. */
export const BOOKING_SETTING = 'documents.booking_before_issue';

/** What stops the issue beside a booking that stands and has no field on the host's window: said there too. */
const NO_FIELD: ReadonlySet<string> = new Set(['invalid_qr_bill', 'swiss_qr_payload_too_long']);

export interface EntryPreviewProps {
  documentId: string;
  /** The version of the draft that will be issued: another one is read again. */
  version?: string;
  /** The host says itself what is open before the issue: here stand the lines, or why there are none. */
  linesOnly?: boolean;
}

export function EntryPreview({ documentId, version, linesOnly = false }: EntryPreviewProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const books = useCan(CAP.readBooks);
  const sales = useCan(CAP.readSales);
  const allowed = books && sales;
  const [always, setAlways] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<{ preview: Preview } | { refused: Err } | null>(null);

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    void client.call('settings_get', { workspaceId, key: BOOKING_SETTING }).then(({ body }) => {
      if (live) setAlways(isErr(body) || (body.setting as { value?: unknown } | undefined)?.value !== 'on_request');
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, allowed]);
  const reads = allowed && (always === true || open);
  useEffect(() => {
    if (!reads) return;
    let live = true;
    setShown(null);
    void client.call('issue_preview', { workspaceId, documentId }).then(({ body }) => {
      if (live) setShown(isErr(body) ? { refused: body } : { preview: body as unknown as Preview });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, documentId, version, reads]);

  if (!allowed || always === null) return null;
  return (
    <div className="entry-preview">
      {!always && <IconButton icon="show" name={t('invoice.issue.preview.show')} context={t('invoice.issue.preview.context')} aria-expanded={open} onClick={() => setOpen(!open)} />}
      {reads && shown === null && <Skeleton rows={3} height={28} />}
      {reads && shown !== null && ('refused' in shown ? <p className="documents-confirm-error" role="alert">{refusedWords(t, shown.refused)}</p> : <Shown shown={shown.preview} linesOnly={linesOnly} />)}
    </div>
  );
}

/** Why it would not be issued, in the words the issue itself uses. */
function refusedWords(t: ReturnType<typeof useT>, error: Err): string {
  const key = invoiceErrorKey(error.error);
  return key === null ? refusalWords(t, error) : t(key);
}

function Shown({ shown, linesOnly }: { shown: Preview; linesOnly: boolean }) {
  const t = useT();
  const refused = (linesOnly && shown.entry !== null ? shown.refusals.filter((r) => NO_FIELD.has(r.error)) : shown.refusals).flatMap((r) => {
    const asked = questionWords(t, questionsOf(r));
    if (r.error === 'order_line_differs') return [...(Array.isArray(r.deviations) ? (r.deviations as Record<string, unknown>[]).map((d) => deviationWords(t, d)) : []), ...asked];
    return asked.length > 0 ? asked : [refusedWords(t, r)];
  });
  // In the window of the issue the booking has one row per account (the page picked on 24.12.2026); the entry itself
  // keeps a row per line of the invoice.
  const every = shown.entry?.lines ?? [];
  const lines = !linesOnly
    ? every
    : every.reduce<typeof every>((rows, l) => {
        const at = rows.findIndex((r) => r.accountNumber === l.accountNumber && r.costCenterName === l.costCenterName && r.currency === l.currency);
        if (at < 0) return [...rows, { ...l }];
        const sum = rows[at] as (typeof every)[number];
        const net = sum.debit + l.debit - sum.credit - l.credit;
        // An account booked on one side keeps its side; debit and credit of one account stand as what is left of them.
        const one = (sum.credit === 0 && l.credit === 0) || (sum.debit === 0 && l.debit === 0);
        rows[at] = one ? { ...sum, debit: sum.debit + l.debit, credit: sum.credit + l.credit } : { ...sum, debit: Math.max(net, 0), credit: Math.max(-net, 0) };
        return rows;
      }, []);
  // What is owed first, then the turnover, the VAT last: a row of turnover carries its tax, the row of the VAT carries none.
  if (linesOnly && lines.length > 2) {
    const [first, ...rest] = lines as [(typeof every)[number], ...typeof every];
    const turnover = (l: (typeof every)[number]) => every.some((e) => e.accountNumber === l.accountNumber && (e.taxAmount ?? null) !== null && e.taxAmount !== 0);
    lines.splice(0, lines.length, first, ...rest.filter(turnover), ...rest.filter((l) => !turnover(l)));
  }
  const currency = lines[0]?.currency ?? '';
  // The currency stands in the head once; a booking in two of them says it on every amount.
  const one = lines.every((l) => l.currency === currency);
  const amount = (minor: number, of: string): string => (minor === 0 ? '' : one ? amountText(minor) : formatMoney(minor, of));
  const head = (key: string): string => (one ? `${t(key)} ${currency}` : t(key));
  const sum = (side: 'debit' | 'credit'): string => amountText(lines.reduce((all, l) => all + l[side], 0));
  return (
    <>
      {shown.entry !== null && (
        <table className="entry-preview-lines">
          <caption className={linesOnly ? 'visually-hidden' : undefined}>{t('invoice.issue.preview.number', { number: shown.number ?? '', date: formatDate(shown.issueDate ?? '') })}</caption>
          <thead>
            <tr>
              <th scope="col">{t('invoice.issue.preview.account')}</th>
              <th scope="col" className="entry-preview-amount">{head('invoice.issue.preview.debit')}</th>
              <th scope="col" className="entry-preview-amount">{head('invoice.issue.preview.credit')}</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={i}>
                <td>
                  <span className="t-num">{l.accountNumber}</span> {l.accountName}
                  {l.costCenterName !== null && <span className="entry-preview-centre">{l.costCenterName}</span>}
                </td>
                <td className="entry-preview-amount t-money">{amount(l.debit, l.currency)}</td>
                <td className="entry-preview-amount t-money">{amount(l.credit, l.currency)}</td>
              </tr>
            ))}
          </tbody>
          {one && (
            <tfoot>
              <tr>
                <th scope="row">{t('invoice.issue.preview.total')}</th>
                <td className="entry-preview-amount t-money">{sum('debit')}</td>
                <td className="entry-preview-amount t-money">{sum('credit')}</td>
              </tr>
            </tfoot>
          )}
        </table>
      )}
      {(linesOnly ? refused : [...refused, ...questionWords(t, shown.warnings)]).map((line) => (
        <p key={line} className="entry-preview-said">
          {line}
        </p>
      ))}
    </>
  );
}
