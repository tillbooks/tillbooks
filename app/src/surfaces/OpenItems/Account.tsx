/**
 * «Kundenakte» (US-A16.21): the customers who owe on the left, one of them on the right with everything in one place: the
 * invoices, the payment line, their credit, what happened (`customer_balance { history: true }`), and one note with a day
 * to come back to them. After booking the file moves on to the next customer (`open_items.after_post`).
 *
 * Where two columns would cut something (a phone, a small window) it is the list, then the file with a way back.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { useT } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Tooltip } from '../../components/Tooltip';
import { LeftGlyph, MailGlyph, PlaceGlyph, RightGlyph } from '../../components/icons/marks';
import type { ToastState } from '../Agent/DecisionToast';
import { FollowUp } from './FollowUp';
import { PayBlock, type AssignedCredit } from './PayBlock';
import type { BookedPayment } from './PayLine';
import { parseCustomerBalance, type CustomerBalanceView, type HistoryEntry } from './model';
import { amountText } from './paySelection';
import { creditText, reminderText, type ViewProps, useSingle } from './shared';
import { customerInScope, neighbour, queueOf, type CustomerRow } from './views';


export interface AccountProps extends ViewProps {
  /** The customer whose file is open (`?file=`); null where one stands at a time shows the list. */
  file: string | null;
  onFile: (key: string | null) => void;
  /** The letter of one run, from the «Verlauf». */
  onRunLetter: (customer: CustomerRow, runId: string) => void;
  onSay: (toast: Omit<ToastState, 'id'>) => void;
}

export function Account({ workspaceId, view, customers, scope, phone, file, onFile, onShown, letterOf, onRunLetter, onSay, onBooked, onAssigned, onStale }: AccountProps) {
  const t = useT();
  const single = useSingle();
  const [afterPost] = usePref<string>('open_items.after_post');
  const queue = useMemo(() => queueOf(customers), [customers]);
  const rows = useMemo(() => queue.filter((c) => customerInScope(c, scope)), [queue, scope]);
  const current = queue.find((c) => c.key === file) ?? (single ? undefined : (rows[0] ?? queue[0]));

  const columns = useMemo<TableColumn<CustomerRow>[]>(
    () => [
      { key: 'customer', header: t('openItems.column.customer'), name: true, value: (c) => c.customerName ?? t('openItems.noCustomer') },
      { key: 'days', header: t('openItems.pay.column.days'), kind: 'number', value: (c) => (c.days > 0 ? c.days : null) },
      { key: 'open', header: t('openItems.column.open'), kind: 'amount', name: true, value: (c) => ({ minor: c.baseMinor, currency: view.baseCurrency }) },
    ],
    [t, view.baseCurrency],
  );
  const list = useTableList<CustomerRow>({ id: 'open-items-queue', name: t('openItems.view.customers'), columns, rows, rowKey: (c) => c.key, loads: 'all', sortOnly: phone });
  useEffect(() => onShown(list.rows.flatMap((c) => c.invoices)), [onShown, list.rows]);

  /** The next one is chosen before the list is read again: this customer may be gone from it. */
  const moveOn = useCallback(() => {
    if (current === undefined) return;
    const next = afterPost === 'stay' || queue.length < 2 ? current : neighbour(queue, current.key, 1);
    onFile(next?.key ?? null);
  }, [afterPost, current, queue, onFile]);
  const booked = useCallback((payment: BookedPayment) => { if (payment.earlier !== true) moveOn(); onBooked(payment); }, [moveOn, onBooked]);
  const stay = useCallback((credit: AssignedCredit) => { if (current !== undefined) onFile(current.key); onAssigned(credit); }, [current, onFile, onAssigned]);

  const left = (
    <div className="oi-card oi-queue">
      <DataTable emptyState={<p className="oi-done">{t('openItems.view.nothing')}</p>} list={list} caption={t('openItems.view.customers')} onRowClick={(c) => onFile(c.key)} rowLabel={(c) => c.customerName ?? t('openItems.noCustomer')} {...(single ? {} : { isRowCurrent: (c: CustomerRow) => c.key === current?.key })} />
    </div>
  );
  const right =
    current === undefined ? null : (
      <File
        key={current.key}
        customer={current}
        position={queue.indexOf(current) + 1}
        count={queue.length}
        workspaceId={workspaceId}
        view={view}
        phone={phone}
        onBack={single ? () => onFile(null) : null}
        onStep={(step) => onFile(neighbour(queue, current.key, step)?.key ?? null)}
        onLetter={letterOf(current.customerId)}
        onRunLetter={onRunLetter}
        onSay={onSay}
        onBooked={booked}
        onAssigned={stay}
        onStale={onStale}
      />
    );
  if (single) return right ?? left;
  return (
    <div className="oi-duo">
      {left}
      {right}
    </div>
  );
}

function Step({ name, disabled = false, onClick, children }: { name: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip content={name} quiet>
      <button type="button" className="btn btn--ghost btn--icon btn--sm" aria-label={name} disabled={disabled} onClick={onClick}>{children}</button>
    </Tooltip>
  );
}

interface FileProps extends Pick<ViewProps, 'workspaceId' | 'view' | 'phone' | 'onBooked' | 'onAssigned' | 'onStale'> {
  customer: CustomerRow;
  position: number;
  count: number;
  /** The way to the list where the file stands alone. */
  onBack: (() => void) | null;
  onStep: (step: 1 | -1) => void;
  onLetter: (() => void) | null;
  onRunLetter: AccountProps['onRunLetter'];
  onSay: AccountProps['onSay'];
}

function File({ customer, position, count, workspaceId, view, phone, onBack, onStep, onLetter, onRunLetter, onSay, onBooked, onAssigned, onStale }: FileProps) {
  const t = useT();
  const client = useClient();
  const { customerId } = customer;
  const [balance, setBalance] = useState<CustomerBalanceView | null>(null);
  const [contact, setContact] = useState<{ email: string | null; city: string | null } | null>(null);

  // Read with the list (`view`): a payment booked or reversed is a line more or less here too.
  useEffect(() => {
    if (customerId === null) return undefined;
    let live = true;
    void client.call('customer_balance', { workspaceId, customerId, history: true }).then((r) => {
      if (live && !isErr(r.body)) setBalance(parseCustomerBalance(r.body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, customerId, view]);
  useEffect(() => {
    if (customerId === null) return undefined;
    let live = true;
    void client.call('get_contact', { workspaceId, contactId: customerId }).then((r) => {
      const c = isErr(r.body) ? undefined : (r.body.contact as { email?: string | null; address?: { city?: string | null } | null } | undefined);
      if (live && c !== undefined) setContact({ email: c.email ?? null, city: c.address?.city ?? null });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, customerId]);

  const ids = new Set(customer.invoices.map((i) => i.documentId));
  const own = view.items.filter((i) => (customerId === null ? ids.has(i.documentId ?? '') || (i.documentId ?? i.paymentId) === customer.key : i.customerId === customerId));
  const reminder = customer.step === 'credit' ? null : reminderText(t, customer.reminder);
  const name = customer.customerName ?? t('openItems.noCustomer');
  return (
    <section className="oi-card oi-file" aria-label={name}>
      <div className="oi-file-head">
        {onBack !== null && <Step name={t('openItems.file.back')} onClick={onBack}><LeftGlyph size={16} /></Step>}
        <h2>{name}</h2>
        <span className="oi-file-steps">
          <Step name={t('openItems.file.previous')} disabled={count < 2} onClick={() => onStep(-1)}><LeftGlyph size={16} /></Step>
          <span className="oi-dim oi-nowrap t-num">{t('openItems.work.count', { shown: position, total: count })}</span>
          <Step name={t('openItems.file.next')} disabled={count < 2} onClick={() => onStep(1)}><RightGlyph size={16} /></Step>
        </span>
      </div>
      <div className="oi-file-facts">
        <span className="oi-open-chip t-num">
          <span className="oi-dim">{t('openItems.file.open')}</span>{' '}
          <b>{customer.dueByCurrency.length === 0 ? amountText(0) : customer.dueByCurrency.map((d) => `${d.currency === view.baseCurrency ? '' : `${d.currency} `}${amountText(d.minor)}`).join(' + ')}</b>
        </span>
        {reminder !== null && (
          <span className="oi-open-chip t-num">
            <span className="oi-dim">{t('openItems.pay.column.reminder')}</span> {reminder}
          </span>
        )}
        {(customer.step === 'credit' || customer.credits.length > 0) && <span className="oi-open-chip t-num">{creditText(t, customer, view.baseCurrency)}</span>}
        <span className="oi-file-line">
          {contact?.email != null && contact.email !== '' && <span className="oi-file-fact"><MailGlyph size={16} />{contact.email}</span>}
          {contact?.city != null && contact.city !== '' && <span className="oi-file-fact"><PlaceGlyph size={16} />{contact.city}</span>}
        </span>
      </div>
      <div className="oi-file-pay">
        <PayBlock
          workspaceId={workspaceId}
          customerId={customerId}
          items={own}
          base={view.baseCurrency}
          unassigned={customer.unassigned}
          reminders={customer.invoices}
          narrow
          startEmpty
          phone={phone}
          onLetter={onLetter ?? undefined}
          onBooked={onBooked}
          onAssigned={onAssigned}
          onStale={onStale}
        />
      </div>
      {balance !== null && (
        <div className="oi-file-past">
          <span className="oi-card-title">{t('openItems.file.history')}</span>
          {(balance.history ?? []).length === 0 ? <p className="oi-dim oi-file-none">{t('openItems.file.nothing')}</p> : <History entries={balance.history ?? []} onLetter={(runId) => onRunLetter(customer, runId)} />}
          {!balance.followUpHidden && <FollowUp workspaceId={workspaceId} customerId={balance.customerId} start={balance.followUp} onSay={onSay} />}
        </div>
      )}
    </section>
  );
}

function History({ entries, onLetter }: { entries: readonly HistoryEntry[]; onLetter: (runId: string) => void }) {
  const t = useT();
  const columns = useMemo<TableColumn<HistoryEntry>[]>(() => {
    const what = (h: HistoryEntry): string => (h.kind === 'reminder' ? t('openItems.file.reminder', { level: h.level ?? 0 }) : t(h.kind === 'payment' ? 'openItems.pay.column.payment' : 'openItems.kind.onAccount.credit'));
    return [
      { key: 'date', header: t('openItems.pay.column.date'), kind: 'date', value: (h) => h.date },
      {
        key: 'what',
        header: t('openItems.file.what'),
        name: true,
        value: what,
        render: (h) => (h.runId === null ? what(h) : <button type="button" className="oi-text-button t-num" onClick={() => onLetter(h.runId as string)}>{what(h)}</button>),
      },
      { key: 'number', header: t('openItems.pay.column.invoice'), value: (h) => h.number },
      ...(entries.some((h) => h.amountMinor !== null) ? [{ key: 'amount', header: t('openItems.file.amount'), kind: 'amount' as const, value: (h: HistoryEntry) => (h.amountMinor === null || h.currency === null ? null : { minor: h.amountMinor, currency: h.currency }) }] : []),
    ];
  }, [t, entries, onLetter]);
  const list = useTableList<HistoryEntry>({ id: 'open-items-history', name: t('openItems.file.history'), columns, rows: entries, rowKey: (h) => `${h.kind}:${h.runId ?? h.paymentId ?? ''}:${h.number ?? ''}`, loads: 'all', sortOnly: true });
  return <DataTable list={list} caption={t('openItems.file.history')} />;
}
