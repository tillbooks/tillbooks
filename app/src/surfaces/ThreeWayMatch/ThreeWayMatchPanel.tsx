/**
 * I04's three-way-match panel: EMBEDDABLE (spec §6: not a new screen), and since D236 the ONE match panel of the
 * Studio: the exceptions drawer and the bill detail (`Purchasing/BillMatchPanel`) both mount it, so both run the
 * same engine, the same tolerance and the same capability gates (row ek-use-two-matches).
 *
 * Given a vendor bill id it shows, in this order:
 *  - the bill's SAVED match when it has one (ek-match-saved): its status, its figures in the match currency, a
 *    draft's "preview until posted" state, and a Reverse icon gated on `purchasing.match_override`;
 *  - otherwise the live `match_three_way_evaluate`: the order picker (ek-match-po-pick, the shared `Select`), the
 *    per-line comparison, the totals in the match currency (ek-match-fx), the VAT flag (ek-match-vat), and
 *    Confirm (in tolerance) or Override (a variance).
 * The pay-gate mark (`match_status_for_bill.payGate`, ek-use-pay-gate) heads the panel, so the bill shows it.
 * D236 slice C1 adds: the freight or surcharge on the bill (ek-match-charges), an input only while
 * `purchasing.bill_charges` sets charges apart, sent as `chargesNetRappen` to evaluate, confirm and override; and
 * the order a captured bill most likely belongs to (ek-match-capture, `po_bill_links.proposal` under
 * `purchasing.capture_proposes_po`), shown as a proposal one click puts into the picker, never a match.
 *
 * Every button follows the verb's capability (ek-match-override): Confirm needs `purchasing.match`, Override and
 * Reverse `purchasing.match_override`; a click that slips through still meets the engine's `permission_denied`.
 * The optional note shows only when `audit.ask_reason` asks for one (D204). Every figure renders VERBATIM from the
 * read verbs and is never recomputed here. It POSTS NOTHING.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Field } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { Status, type StatusKind } from '../../components/Status';
import { Skeleton, refusalText } from '../../components/states';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { parseAmountCh } from '../LandedCosts/parseAmount';

const newKey = () => crypto.randomUUID();

/** Releasing a bill for payment is consequential. Held as a value so the Modal role travels as a
 *  prop, not a literal attribute on the component (the modal-role source guard). */
const ALERT_DIALOG = 'alertdialog' as const;

/**
 * A match state as the one `Status` word (K-22): glyph AND label, never colour alone. Shared by the
 * exception list, the drawer header, the evaluation and each comparison line.
 */
export const MATCH_STATUS_KIND: Record<string, StatusKind> = {
  matched: 'success',
  partial: 'warn',
  overridden: 'warn',
  variance: 'danger',
  nothing_received: 'pending',
  no_candidate_po: 'neutral',
  already_matched: 'success',
  in_tolerance: 'success',
  none: 'neutral',
  reversed: 'neutral',
};

interface EvalLine {
  poLineId: string;
  poNumber?: string;
  itemId: string | null;
  itemName?: string | null;
  description: string | null;
  orderedQty: number;
  receivedQty: number;
  alreadyBilledQty: number;
  billedNowQty: number;
  unitPricePoRappen: number;
  extendedPoRappen: number;
  qtyVariance: number;
  lineStatus: string;
}

interface Evaluation {
  billId: string;
  poId: string | null;
  supplierId?: string;
  status: string;
  billConvertible: boolean;
  lines: EvalLine[];
  totalExpectedRappen: number;
  totalBilledRappen: number;
  valueVarianceRappen: number;
  matchCurrency?: string;
  totalExpectedMinor?: number;
  totalBilledMinor?: number;
  valueVarianceMinor?: number;
  toleranceMinor?: number;
  consumesOnPost?: boolean;
  vat?: { status: string };
  /** ek-match-charges: the charge set apart before the comparison, in the bill currency. */
  chargesMinor?: number;
  landedCostProposal?: { amountMinor: number; currency: string } | null;
}

/** ek-match-capture: the order `po_bill_links` proposes for a bill without a link. */
interface PoProposal {
  poId: string;
  poNumber: string;
  basis: string;
}

interface SavedMatch {
  id: string;
  status: string;
  consumption?: string;
  matchCurrency?: string;
  totalExpectedMinor?: number;
  totalBilledMinor?: number;
  valueVarianceMinor?: number;
  totalExpectedRappen: number;
  totalBilledRappen: number;
  valueVarianceRappen: number;
  poNumbers?: (string | null)[];
  reversingMatchId?: string | null;
}

interface PoOption {
  id: string;
  number: string;
  status: string;
}

interface PayGate {
  mode: string;
  mark: string;
  hold: boolean;
}

/** Which consequential write the confirm alertdialog is gating, or none while it is closed. */
type Intent = 'confirm' | 'override' | 'reverse' | null;

export interface ThreeWayMatchPanelProps {
  billId: string;
  /** The bill's supplier: when given, the panel offers that supplier's open orders to pick from. */
  vendorId?: string;
  /** Called after a successful confirm / override / reverse so a host can refresh its own list. */
  onMatched?: () => void;
  /**
   * Notifies a host `DetailDrawer` when this panel opens or closes its confirm alertdialog, so the
   * drawer can drop its own focus trap (`trapActive={false}`) while the nested dialog owns focus and
   * Escape. Absent when the panel is embedded inline (A17 / I01), where there is no host trap.
   */
  onDialogOpenChange?: (open: boolean) => void;
}

const minor = (amount: number) => (amount / 100).toLocaleString('de-CH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (amount: number | undefined, fallback: number, currency: string | undefined) =>
  currency === undefined || currency === 'CHF' ? minor(amount ?? fallback) : `${currency} ${minor(amount ?? fallback)}`;

export function ThreeWayMatchPanel({ billId, vendorId, onMatched, onDialogOpenChange }: ThreeWayMatchPanelProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [saved, setSaved] = useState<SavedMatch | null>(null);
  const [gate, setGate] = useState<PayGate | null>(null);
  const [orders, setOrders] = useState<PoOption[]>([]);
  const [poId, setPoId] = useState('');
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const [intent, setIntent] = useState<Intent>(null);
  const [reason, setReason] = useState('');
  const askReason = useAskReason();
  // ek-match-charges: the charge mode (`purchasing.bill_charges`), the typed amount and the amount applied.
  const [chargesMode, setChargesMode] = useState('variance');
  const [chargesText, setChargesText] = useState('');
  const [charges, setCharges] = useState(0);
  // ek-match-capture: the proposed order, or null.
  const [proposal, setProposal] = useState<PoProposal | null>(null);

  // Keep a host DetailDrawer's focus trap in step with our alertdialog: while it is open the drawer
  // must yield the trap (D118 DetailDrawer.trapActive), and reclaim it when the dialog closes.
  useEffect(() => {
    onDialogOpenChange?.(intent !== null);
  }, [intent, onDialogOpenChange]);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    setLoading(true);
    const [res, list, status, links, chargesSetting] = await Promise.all([
      client.call('match_three_way_evaluate', { workspaceId, billId, ...(poId !== '' ? { poId } : {}), ...(charges > 0 ? { chargesNetRappen: charges } : {}) }),
      client.call('match_three_way_list', { workspaceId, billId }),
      client.call('match_status_for_bill', { workspaceId, billId }),
      client.call('po_bill_links', { workspaceId, billId }),
      client.call('settings_get', { workspaceId, key: 'purchasing.bill_charges' }),
    ]);
    setLoading(false);
    const mode = isErr(chargesSetting.body) ? undefined : (chargesSetting.body as { setting?: { value?: unknown } }).setting?.value;
    setChargesMode(mode === 'split' || mode === 'landed_cost' ? mode : 'variance');
    const proposed = isErr(links.body) ? null : ((links.body as { proposal?: unknown }).proposal as PoProposal | null | undefined);
    setProposal(proposed !== null && proposed !== undefined && typeof proposed.poId === 'string' ? proposed : null);
    if (!isErr(list.body)) {
      const rows = (list.body as unknown as { matches?: SavedMatch[] }).matches ?? [];
      setSaved(rows.find((m) => m.status !== 'reversed' && (m.reversingMatchId ?? null) === null) ?? null);
    } else {
      setSaved(null);
    }
    setGate(isErr(status.body) ? null : ((status.body as unknown as { payGate?: PayGate }).payGate ?? null));
    if (isErr(res.body)) {
      setEvaluation(null);
      setMessage(refusalText(t, res.body, { own: 'procurement.match.error' }) || res.body.error);
      return;
    }
    setEvaluation((res.body as unknown as { evaluation: Evaluation }).evaluation);
    setMessage('');
  }, [client, workspaceId, billId, poId, charges, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // The charge is applied when the field is left (or Enter), so the evaluation is not re-run per keystroke.
  const applyCharges = (): void => {
    const parsed = chargesText.trim() === '' ? 0 : parseAmountCh(chargesText);
    if (parsed === null || parsed < 0) {
      setMessage(t('procurement.match.chargesInvalid'));
      return;
    }
    if (parsed !== charges) setCharges(parsed);
  };
  // The charge travels only while the setting sets charges apart; under `variance` the engine ignores it.
  const chargesInput = useMemo(() => (chargesMode !== 'variance' && charges > 0 ? { chargesNetRappen: charges } : {}), [chargesMode, charges]);

  // The supplier's open orders, for the picker (ek-match-po-pick).
  const supplier = vendorId ?? evaluation?.supplierId;
  useEffect(() => {
    if (workspaceId === null || supplier === undefined) return;
    void (async () => {
      const res = await client.call('po_list', { workspaceId, supplierContactId: supplier });
      if (isErr(res.body)) return;
      const raw = (res.body as unknown as { pos?: unknown }).pos;
      const pos = Array.isArray(raw) ? (raw as PoOption[]) : [];
      setOrders(pos.filter((p) => p.status === 'sent' || p.status === 'received'));
    })();
  }, [client, workspaceId, supplier]);

  const confirm = useCallback(async () => {
    if (workspaceId === null || evaluation === null) return;
    setMessage('');
    const pinned = poId !== '' ? poId : evaluation.poId;
    const res = await client.call('match_three_way_create', { workspaceId, billId, evaluation, ...(pinned !== null ? { poId: pinned } : {}), ...chargesInput, idempotencyKey: newKey() });
    if (isErr(res.body)) {
      setMessage(refusalText(t, res.body, { own: 'procurement.match.error' }) || res.body.error);
      return;
    }
    setIntent(null);
    setDone('matched');
    onMatched?.();
  }, [client, workspaceId, billId, evaluation, poId, chargesInput, t, onMatched]);

  const override = useCallback(async () => {
    if (workspaceId === null || evaluation === null) return;
    setMessage('');
    const note = optionalReason(reason);
    const pinned = poId !== '' ? poId : evaluation.poId;
    const res = await client.call('match_three_way_override', {
      workspaceId,
      billId,
      evaluation,
      ...(pinned !== null ? { poId: pinned } : {}),
      ...(note === undefined ? {} : { reason: note }),
      ...chargesInput,
      idempotencyKey: newKey(),
    });
    if (isErr(res.body)) {
      setMessage(refusalText(t, res.body, { own: 'procurement.match.error' }) || res.body.error);
      return;
    }
    setIntent(null);
    setDone('overridden');
    onMatched?.();
  }, [client, workspaceId, billId, evaluation, poId, reason, chargesInput, t, onMatched]);

  const reverse = useCallback(async () => {
    if (workspaceId === null || saved === null) return;
    setMessage('');
    const note = optionalReason(reason);
    const res = await client.call('match_three_way_reverse', { workspaceId, matchId: saved.id, ...(note === undefined ? {} : { reason: note }), idempotencyKey: newKey() });
    if (isErr(res.body)) {
      setMessage(refusalText(t, res.body, { own: 'procurement.match.error' }) || res.body.error);
      return;
    }
    setIntent(null);
    setDone(null);
    setSaved(null);
    onMatched?.();
    void load();
  }, [client, workspaceId, saved, reason, t, onMatched, load]);

  const open = (next: Intent) => {
    setMessage('');
    setReason('');
    setIntent(next);
  };
  const closeDialog = () => {
    setIntent(null);
    setMessage('');
  };

  const gateLine =
    gate === null ? null : gate.hold ? (
      <Status kind="danger" label={t('procurement.match.gate.hold')} />
    ) : null;

  if (loading) {
    return (
      <section className="twm-panel" aria-label={t('procurement.match.title')} aria-busy="true">
        <h3>{t('procurement.match.title')}</h3>
        <Skeleton rows={3} height={24} />
      </section>
    );
  }

  const dialog = (
    <Modal
      open={intent !== null}
      onClose={closeDialog}
      // A consequential release/override/reverse confirm is an alertdialog (Modal hosts the role on its own
      // div; the role travels as a prop, per the modal-role guard). It does not dismiss on a stray scrim click.
      role={ALERT_DIALOG}
      title={
        intent === 'override'
          ? t('procurement.match.overrideTitle')
          : intent === 'reverse'
            ? t('procurement.match.reverseTitle')
            : t('procurement.match.confirmTitle')
      }
      closeLabel={t('procurement.match.cancel')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={closeDialog}>
            {t('procurement.match.cancel')}
          </button>
          {intent === 'override' && (
            <button type="button" className="btn btn--danger" disabled={!can(CAP.purchasingMatchOverride)} onClick={() => void override()}>
              {t('procurement.match.overrideConfirm')}
            </button>
          )}
          {intent === 'reverse' && (
            <button type="button" className="btn btn--danger" disabled={!can(CAP.purchasingMatchOverride)} onClick={() => void reverse()}>
              {t('procurement.match.reverseConfirm')}
            </button>
          )}
          {intent === 'confirm' && (
            <button type="button" className="btn btn--primary" disabled={!can(CAP.purchasingMatch)} onClick={() => void confirm()}>
              {t('procurement.match.releaseConfirm')}
            </button>
          )}
        </>
      }
    >
      <p className="twm-note">
        {intent === 'override'
          ? t('procurement.match.overrideBody')
          : intent === 'reverse'
            ? t('procurement.match.reverseBody')
            : t('procurement.match.confirmBody')}
      </p>
      {(intent === 'override' || intent === 'reverse') && askReason && (
        <Field label={t('procurement.match.reason')}>
          <input type="text" className="field" value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      )}
      {message !== '' && (
        <p className="twm-state" role="alert">
          <Status kind="danger" label={message} />
        </p>
      )}
    </Modal>
  );

  // --- The saved match (ek-match-saved) --------------------------------------------------------
  if (saved !== null) {
    return (
      <section className="twm-panel" aria-label={t('procurement.match.title')}>
        <h3>{t('procurement.match.saved')}</h3>
        <p className="twm-state" role="status">
          <Status kind={MATCH_STATUS_KIND[saved.status] ?? 'neutral'} label={t(`procurement.match.status.${saved.status}`)} />
          {saved.consumption === 'pending' && <Status kind="pending" label={t('procurement.match.pending')} />}
          {gateLine}
        </p>
        {done !== null && (
          <p className="twm-state" role="status">
            <Status kind="success" label={t(`procurement.match.done.${done}`)} />
          </p>
        )}
        <dl className="twm-totals">
          {saved.poNumbers !== undefined && saved.poNumbers.length > 0 && (
            <div>
              <dt>{t('procurement.match.po')}</dt>
              <dd>{saved.poNumbers.filter((n) => n !== null).join(', ')}</dd>
            </div>
          )}
          <div>
            <dt>{t('procurement.match.expected')}</dt>
            <dd className="t-money">{money(saved.totalExpectedMinor, saved.totalExpectedRappen, saved.matchCurrency)}</dd>
          </div>
          <div>
            <dt>{t('procurement.match.billed')}</dt>
            <dd className="t-money">{money(saved.totalBilledMinor, saved.totalBilledRappen, saved.matchCurrency)}</dd>
          </div>
          <div>
            <dt>{t('procurement.match.valueVar')}</dt>
            <dd className="t-money">{money(saved.valueVarianceMinor, saved.valueVarianceRappen, saved.matchCurrency)}</dd>
          </div>
        </dl>
        {can(CAP.purchasingMatchOverride) && (
          <div className="twm-actions">
            <IconButton icon="restore" name={t('procurement.match.reverse')} context={t('procurement.match.saved')} small onClick={() => open('reverse')} />
          </div>
        )}
        {dialog}
      </section>
    );
  }

  if (evaluation === null || (evaluation.status === 'no_candidate_po' && orders.length === 0)) {
    return (
      <section className="twm-panel" aria-label={t('procurement.match.title')}>
        <h3>{t('procurement.match.title')}</h3>
        <p>{message !== '' ? message : t('procurement.match.empty')}</p>
      </section>
    );
  }

  const status = evaluation.status;
  const canConfirm = (status === 'matched' || status === 'partial') && can(CAP.purchasingMatch);
  const vatFlag = evaluation.vat?.status === 'mismatch' || evaluation.vat?.status === 'mixed' ? evaluation.vat.status : null;
  const multiPo = new Set(evaluation.lines.map((l) => l.poNumber ?? '')).size > 1;

  // Text left, quantities right (numeric, `.t-num`); status the Status word. Nothing is
  // recomputed here: every quantity, price and status renders verbatim from `match_three_way_evaluate`.
  const lineColumns: DataTableColumn<EvalLine>[] = [
    ...(multiPo ? [{ key: 'po', header: t('procurement.match.po'), render: (l: EvalLine) => l.poNumber ?? '' }] : []),
    { key: 'item', name: true, header: t('procurement.match.col.item'), render: (l) => l.description ?? l.itemName ?? t('states.nameMissing') },
    { key: 'ordered', header: t('procurement.match.col.ordered'), numeric: true, render: (l) => l.orderedQty },
    { key: 'received', header: t('procurement.match.col.received'), numeric: true, render: (l) => l.receivedQty },
    { key: 'alreadyBilled', header: t('procurement.match.col.alreadyBilled'), numeric: true, render: (l) => l.alreadyBilledQty },
    { key: 'thisBill', header: t('procurement.match.col.thisBill'), numeric: true, render: (l) => l.billedNowQty },
    { key: 'qtyVar', header: t('procurement.match.col.qtyVar'), numeric: true, render: (l) => l.qtyVariance },
    {
      key: 'status',
      header: t('procurement.match.col.status'),
      render: (l) => <Status kind={MATCH_STATUS_KIND[l.lineStatus] ?? 'neutral'} label={t(`procurement.match.status.${l.lineStatus}`)} />,
    },
  ];

  const lineClass = (l: EvalLine): string | undefined => {
    if (l.lineStatus === 'variance') return 'twm-line--variance';
    if (l.lineStatus === 'nothing_received' || l.lineStatus === 'no_candidate_po') return 'twm-line--blocked';
    return undefined;
  };

  const cur = evaluation.matchCurrency;
  const chosenPo = poId !== '' ? poId : (evaluation.poId ?? '');

  return (
    <section className="twm-panel" aria-label={t('procurement.match.title')}>
      <h3>{t('procurement.match.title')}</h3>

      <p className="twm-state" role="status">
        <Status kind={MATCH_STATUS_KIND[status] ?? 'neutral'} label={t(`procurement.match.status.${status}`)} />
        {evaluation.consumesOnPost === true && done === null && <Status kind="pending" label={t('procurement.match.pending')} />}
        {vatFlag !== null && <Status kind="warn" label={t(`procurement.match.vat.${vatFlag}`)} />}
        {(evaluation.chargesMinor ?? 0) > 0 && (
          <Status kind="neutral" label={evaluation.landedCostProposal ? t('procurement.match.chargesLandedCost') : t('procurement.match.charges')} />
        )}
        {gateLine}
      </p>

      {proposal !== null && proposal.poId !== chosenPo && done === null && (
        <p className="twm-state twm-proposal" role="status">
          <Status kind="pending" label={t('procurement.match.proposal', { number: proposal.poNumber })} />
          <IconButton
            icon="done"
            small
            name={t('procurement.match.adoptProposal')}
            context={t(`procurement.match.proposalBasis.${proposal.basis === 'reference' || proposal.basis === 'amount' ? proposal.basis : 'supplier'}`)}
            onClick={() => {
              setPoId(proposal.poId);
              setDone(null);
              setMessage('');
            }}
          />
        </p>
      )}

      {chargesMode !== 'variance' && done === null && (
        <Field label={t('procurement.match.chargesInput')} size="amount">
          <input
            className="field"
            inputMode="decimal"
            placeholder="0.00"
            value={chargesText}
            onChange={(e) => setChargesText(e.target.value)}
            onBlur={applyCharges}
            onKeyDown={(e) => {
              if (e.key === 'Enter') applyCharges();
            }}
          />
        </Field>
      )}

      {orders.length > 0 && done === null && (
        <div className="po-field">
          <span>{t('procurement.match.po')}</span>
          <Select
            value={chosenPo}
            onChange={(value) => {
              setPoId(value);
              setDone(null);
              setMessage('');
            }}
            options={orders.map((p) => ({ value: p.id, label: p.number }))}
            placeholder={t('procurement.match.po')}
            ariaLabel={t('procurement.match.po')}
          />
        </div>
      )}

      {done !== null ? (
        <p className="twm-state" role="status">
          <Status kind="success" label={t(`procurement.match.done.${done}`)} />
        </p>
      ) : (
        <>
          {evaluation.lines.length > 0 && (
            <DataTable columns={lineColumns} rows={evaluation.lines} rowKey={(l) => l.poLineId} caption={t('procurement.match.linesCaption')} rowClassName={lineClass} />
          )}

          <dl className="twm-totals">
            <div>
              <dt>{t('procurement.match.expected')}</dt>
              <dd className="t-money">{money(evaluation.totalExpectedMinor, evaluation.totalExpectedRappen, cur)}</dd>
            </div>
            <div>
              <dt>{t('procurement.match.billed')}</dt>
              <dd className="t-money">{money(evaluation.totalBilledMinor, evaluation.totalBilledRappen, cur)}</dd>
            </div>
            <div>
              <dt>{t('procurement.match.valueVar')}</dt>
              <dd className="t-money">{money(evaluation.valueVarianceMinor, evaluation.valueVarianceRappen, cur)}</dd>
            </div>
            {evaluation.toleranceMinor !== undefined && (
              <div>
                <dt>{t('procurement.match.tolerance')}</dt>
                <dd className="t-money">{money(evaluation.toleranceMinor, 0, cur)}</dd>
              </div>
            )}
          </dl>

          <div className="twm-actions">
            {(status === 'matched' || status === 'partial') && (
              <button type="button" className="btn btn--primary btn--sm" disabled={!canConfirm} onClick={() => open('confirm')}>
                {t('procurement.match.confirm')}
              </button>
            )}
            {status === 'variance' && (
              <button type="button" className="btn btn--secondary btn--sm" disabled={!can(CAP.purchasingMatchOverride)} onClick={() => open('override')}>
                {t('procurement.match.override')}
              </button>
            )}
          </div>
          {message !== '' && intent === null && (
            <p className="twm-state" role="status">
              <Status kind="danger" label={message} />
            </p>
          )}
        </>
      )}

      {dialog}
    </section>
  );
}

export default ThreeWayMatchPanel;
