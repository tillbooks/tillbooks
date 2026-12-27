/**
 * D236 Einkauf, match slice (ek-use-bill-from-po, ek-use-bill-from-receipt): "Rechnung erfassen" from an order or
 * from its receipts. One icon (its words on hover), mounted with one line on the PO detail (`Purchasing.tsx`, the
 * PO slice's file) and, with `receiptIds`, on a receipt (`GoodsReceipt`). It runs `po_bill_draft`, which drafts the
 * A17 bill(s) prefilled from the order and never posts, then opens the first draft in the Kreditoren so a person
 * checks it against the paper bill and posts it there.
 *
 * The icon follows the verb's capabilities (`manage_master_data` and A17's `post`); the engine is the real gate. A
 * refusal shows as the one Status word with the catalogue's words.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { billHref } from '../../lib/addresses';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { Status } from '../../components/Status';
import { refusalText } from '../../components/states';
import { FillWarnings, parseFillWarnings, type FillWarning } from './FillWarnings';

export interface PoBillDraftButtonProps {
  poId?: string;
  /** Draft from these posted receipts only (their order is taken from them). */
  receiptIds?: string[];
  /** What the act applies to, for the tooltip: the order or receipt number. */
  context: string;
  /** Called with the drafted bill ids; without it the first draft opens in the Kreditoren. */
  onDrafted?: (billIds: string[]) => void;
}

export function PoBillDraftButton({ poId, receiptIds, context, onDrafted }: PoBillDraftButtonProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const { can } = useCapabilities();
  const [message, setMessage] = useState('');
  const [warnings, setWarnings] = useState<FillWarning[]>([]);
  const [busy, setBusy] = useState(false);

  if (!can(CAP.manageMasterData) || !can(CAP.post)) return null;

  const draft = async () => {
    if (workspaceId === null || busy) return;
    setBusy(true);
    setMessage('');
    setWarnings([]);
    const res = await client.call('po_bill_draft', {
      workspaceId,
      ...(poId !== undefined ? { poId } : {}),
      ...(receiptIds !== undefined && receiptIds.length > 0 ? { receiptIds } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
    setBusy(false);
    if (isErr(res.body)) {
      setMessage(refusalText(t, res.body, { own: 'procurement.match.error' }) || res.body.error);
      return;
    }
    const bills = ((res.body as unknown as { bills?: { vendorBillId: string }[] }).bills ?? []).map((b) => b.vendorBillId);
    // US-D00.14a: a value of the item that was skipped is read here, so the draft does not open over it.
    const skipped = parseFillWarnings(res.body);
    setWarnings(skipped);
    if (onDrafted !== undefined) onDrafted(bills);
    else if (skipped.length === 0 && bills[0] !== undefined) navigate(billHref(bills[0]));
  };

  return (
    <span className="twm-ref">
      <IconButton icon="add" name={t('procurement.match.billDraft')} context={context} small disabled={busy} onClick={() => void draft()} />
      {message !== '' && <Status kind="danger" label={message} />}
      <FillWarnings warnings={warnings} />
    </span>
  );
}

export default PoBillDraftButton;
