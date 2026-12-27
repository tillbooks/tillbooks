/**
 * The receipt column of the MWST-Abrechnung (round 3, the owner's pick «Panel rechts», 12.12.2026).
 *
 * The selected booking's Beleg, in the browser's own viewer (`LinkedBelegPreview`, the Journal's), with the
 * booking's Dateien under it, so a booking without a receipt offers «Beleg anhängen» right here. The period list,
 * the sticky head and the booking list stay where they are: this is a docked column, not an overlay. The person
 * setting `vat.return_receipt_open` moves it over the page (`overlay`) or under the booking (`inline`); the phone
 * gets the full-screen sheet from CSS.
 *
 * The arrow keys walk the bookings while it is open (r-keys); the host owns the list, so it owns the keys too.
 */
import { useT, formatDate } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { LinkedBelegPreview } from '../../components/BelegPreview';
import { LinkedFiles, type LinkedFilesWaiting, type RefusedAway } from '../Files/LinkedFiles';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { Skeleton } from '../../components/states';
import { useEntry } from '../Bank/panelData';
import { useAccountNames } from '../Agent/useAccountNames';
import type { DrillEntry } from './FormLineTable';
import { money, type Unit } from './money';

export type ReceiptOpen = 'panel' | 'overlay' | 'inline';

export interface ReceiptPanelProps {
  workspaceId: string;
  entry: DrillEntry;
  mode: ReceiptOpen;
  /** The receipt count changed (a file was attached): the host recounts the drill and the checks. */
  onChanged: () => void;
  /** A question about a file is open or waits, or a refusal stands to be read. */
  onWaiting: (state: LinkedFilesWaiting) => void;
  /** A file of this booking that did not arrive after the receipt was closed. */
  onRefusedAway: (file: RefusedAway) => void;
  onOpenEntry: (entryId: string) => void;
  onClose: () => void;
  reloadKey: number;
  /** Round 4 (D272): the Ziffer the booking counts in, shown among its facts. */
  ziffer?: string | null;
  currency: Unit;
  /** «1 von 6»: the booking's place in the walk (the Ziffer's list, or every booking without a receipt). */
  position?: { index: number; total: number } | null;
  onWalk?: (dir: 1 | -1) => void;
}

export function ReceiptPanel({ workspaceId, entry, mode, onChanged, onWaiting, onRefusedAway, onOpenEntry, onClose, reloadKey, ziffer = null, currency, position = null, onWalk }: ReceiptPanelProps) {
  const t = useT();
  const { can } = useCapabilities();
  // The head names the booking by its reference and date (the approved page); the text is the first fact below,
  // so the same words never stand twice in one panel. A booking without a reference shows its date alone.
  const title = entry.ref ?? null;
  // The whole booking (round 4, the owner: "see the whole booking detail"): the existing `get_entry` read the Bank
  // and the Journal use, for Soll, Haben and the MWST-Code. The upload below stays usable while it loads.
  const detail = useEntry(workspaceId, entry.id);
  const names = useAccountNames(true);
  const lines = detail.entry?.lines ?? [];
  const accountsWhere = (side: 'debit' | 'credit') =>
    [...new Set(lines.filter((l) => (side === 'debit' ? l.debit : l.credit) > 0).map((l) => names.get(l.account) ?? l.account))].join(', ');
  const taxCodes = [...new Set(lines.map((l) => l.taxCode).filter((c): c is string => c !== null && c !== ''))].join(', ');
  return (
    <aside className={`vr-receipt vr-receipt--${mode}`} aria-label={t('vat.return.receipt.title')} data-entry={entry.id}>
      <header className="vr-receipt-head">
        {/* Reference over date in one block, so the walk position and the four icons keep the head's one line
            even in the narrow docked panel and on the phone sheet. */}
        <span className="vr-receipt-name">
          {title !== null && (
            <span className="vr-receipt-title" title={title}>
              {title}
            </span>
          )}
          <span className="vr-receipt-date">{formatDate(entry.date)}</span>
        </span>
        <span className="vr-receipt-actions">
          {position !== null && position.total > 0 && (
            <span className="vr-receipt-pos t-money">{t('vat.return.receipt.pos', { index: position.index + 1, total: position.total })}</span>
          )}
          {onWalk !== undefined && position !== null && (
            <>
              {/* The context names the keys that walk too (the tooltip's second line), as the close button's does. */}
              <IconButton
                quiet={false}
                icon="previous"
                small
                name={t('vat.return.receipt.prev')}
                context={t('vat.return.receipt.keys')}
                disabled={position.index <= 0}
                onClick={() => onWalk(-1)}
              />
              <IconButton
                quiet={false}
                icon="next"
                small
                name={t('vat.return.receipt.next')}
                context={t('vat.return.receipt.keys')}
                disabled={position.index >= position.total - 1}
                onClick={() => onWalk(1)}
              />
            </>
          )}
          <IconButton icon="open" small name={t('vat.return.openEntry')} context={entry.ref ?? formatDate(entry.date)} onClick={() => onOpenEntry(entry.id)} />
          <IconButton icon="close" small context={t('vat.return.receipt.keys')} onClick={onClose} />
        </span>
      </header>
      <div className="vr-receipt-body">
        {/* The booking's facts first (D272): the drill row's, then Soll, Haben and MWST-Code from `get_entry`. */}
        <dl className="vr-facts">
          <dt>{t('vat.return.drillCol.text')}</dt>
          <dd>{entry.description ?? entry.ref ?? ''}</dd>
          {entry.counterparty != null && entry.counterparty !== '' && (
            <>
              <dt>{t('vat.return.drillCol.party')}</dt>
              <dd>{entry.counterparty}</dd>
            </>
          )}
          {detail.loading ? (
            <>
              <dt>{t('vat.return.receipt.soll')}</dt>
              <dd>
                <Skeleton rows={1} height={16} />
              </dd>
            </>
          ) : (
            detail.entry !== null && (
              <>
                <dt>{t('vat.return.receipt.soll')}</dt>
                <dd>{accountsWhere('debit')}</dd>
                <dt>{t('vat.return.receipt.haben')}</dt>
                <dd>{accountsWhere('credit')}</dd>
              </>
            )
          )}
          {entry.baseMinor != null && (
            <>
              <dt>{t('vat.return.drillCol.amount')}</dt>
              <dd className="t-money">{money(entry.baseMinor, currency)}</dd>
            </>
          )}
          {entry.taxMinor != null && (
            <>
              <dt>{t('vat.return.drillCol.tax')}</dt>
              <dd className="t-money">{money(entry.taxMinor, currency)}</dd>
            </>
          )}
          {!detail.loading && detail.entry !== null && (
            <>
              <dt>{t('vat.return.receipt.taxCode')}</dt>
              <dd>{taxCodes === '' ? t('vat.return.receipt.noTaxCode') : taxCodes}</dd>
            </>
          )}
          {ziffer !== null && (
            <>
              <dt>{t('vat.return.col.ziffer')}</dt>
              <dd>{ziffer}</dd>
            </>
          )}
        </dl>
        <LinkedBelegPreview
          workspaceId={workspaceId}
          entityKind="journal_entry"
          entityId={entry.id}
          places={detail.places}
          canRead={can(CAP.readMasterData) && can(CAP.readFileContent)}
          reloadKey={reloadKey}
        />
        <LinkedFiles
          workspaceId={workspaceId}
          entityKind="journal_entry"
          entityId={entry.id}
          places={detail.places}
          title={t('vat.return.receipt.files')}
          // Without a file the empty preview above already says it: no second heading over the drop zone.
          titleHidden={(entry.receiptCount ?? 0) === 0}
          attachLabel={t('vat.return.receipt.attach')}
          dropZone={(entry.receiptCount ?? 0) === 0}
          onChanged={onChanged}
          onWaiting={onWaiting}
          onRefusedAway={onRefusedAway}
        />
      </div>
    </aside>
  );
}
