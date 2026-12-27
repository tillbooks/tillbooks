/**
 * D00 US-D00.54: «Stammdaten geändert» on an open draft. Reads `document_item_changes` for a saved, clean draft and,
 * when an item's price, VAT code or account moved since the line was filled, shows one badge: the changes on hover
 * or focus, «übernehmen» takes them all through `document_item_changes_apply` (versioned; a draft that moved is
 * refused `draft_changed` and the badge reads again). A typed value is never listed, so it is never written.
 *
 * D00 G1 re-cut (v2 point 4): a line blocked `unit_factor_changed` (the item prices its unit for a new factor) carries
 * a re-stamp offer. It shows as one icon button per such line, its words on hover; a click re-stamps that line through
 * the same versioned write (`restamp: [position]`), the live factor and its price in one audited change.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT, formatMoney } from '../../i18n';
import { ErrorBanner } from '../../components/states';
import { Tooltip } from '../../components/Tooltip';
import { WarnTriangleGlyph } from '../../components/icons';
import { IconButton } from '../../components/IconButton';

export interface ItemChange {
  position: number;
  field: 'unitPriceMinor' | 'taxCode' | 'accountId';
  from: number | string | null;
  to: number | string | null;
  blocked: string | null;
  /** G1 re-cut: on a line blocked `unit_factor_changed`, the live factor and its price a re-stamp would write. */
  restamp?: { unit: string; unitNum: number; unitDen: number; priceMinor: number };
}

/** What the take wrote, by the stored line's id: the position is the engine's, never an index into the editor's list. */
export interface AppliedChange {
  lineId: string;
  field: ItemChange['field'];
  to: number | string | null;
}

/** G1 re-cut: a line the apply re-stamped (the live factor and its price). */
export interface RestampedLine {
  lineId: string;
  unit: string;
  unitNum: number;
  unitDen: number;
  from: number | string | null;
  to: number;
}

interface Props {
  workspaceId: string;
  documentId: string;
  currency: string;
  /** Bumped by the editor after every save, so the hint reads the draft as stored. */
  revision: number;
  /** Unsaved edits, a save on its way or an open confirm: nothing is read or offered (it compares against what is stored). */
  waiting: boolean;
  /** One write at a time on the draft: false when another one is out, and then nothing is taken. */
  beginTake: () => boolean;
  endTake: () => void;
  onApplied: (applied: AppliedChange[], restamped: RestampedLine[]) => void;
}

export function ItemChangesHint({ workspaceId, documentId, currency, revision, waiting, beginTake, endTake, onApplied }: Props) {
  const t = useT();
  const client = useClient();
  const [state, setState] = useState<{ version: string; changes: ItemChange[]; auto: boolean } | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  /** Bumped when a take is refused `draft_changed`: what the badge shows is no longer what is stored. */
  const [reread, setReread] = useState(0);

  // A refusal belongs to the draft as it was; the next save or take starts clean.
  useEffect(() => setError(null), [revision]);

  useEffect(() => {
    if (waiting) return;
    let live = true;
    setState(null);
    void client.call('document_item_changes', { workspaceId, documentId }).then(({ body }) => {
      if (!live || isErr(body)) return;
      setState({ version: String(body.version), changes: (body.changes as ItemChange[]) ?? [], auto: body.apply === 'auto' });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, documentId, revision, waiting, reread]);

  const takeable = (state?.changes ?? []).filter((c) => c.blocked === null);
  const restampable = (state?.changes ?? []).filter((c) => c.blocked === 'unit_factor_changed' && c.restamp !== undefined);

  async function take(restamp?: number) {
    if (state === null || waiting || !beginTake()) return;
    setBusy(true);
    setError(null);
    const { body } = await client.call('document_item_changes_apply', {
      workspaceId,
      documentId,
      version: state.version,
      // A re-stamp takes that one line only; the take takes every takeable change.
      positions: restamp === undefined ? [...new Set(takeable.map((c) => c.position))] : [],
      ...(restamp === undefined ? {} : { restamp: [restamp] }),
      idempotencyKey: `dica-${documentId}-${state.version}${restamp === undefined ? '' : `-r${restamp}`}`,
    });
    setBusy(false);
    endTake();
    if (isErr(body)) {
      setError(body);
      if (body.error === 'draft_changed') setReread((n) => n + 1);
      return;
    }
    onApplied((body.applied as AppliedChange[]) ?? [], (body.restamped as RestampedLine[] | undefined) ?? []);
  }

  // refresh: the company takes the changes when the draft opens (through the same versioned write). After a refusal it is
  // the person's press again, so a take that keeps being refused never repeats by itself.
  useEffect(() => {
    if (state !== null && state.auto && takeable.length > 0 && error === null) void take();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  if (waiting || state === null || state.changes.length === 0) return error !== null ? <ErrorBanner error={error} /> : null;

  const value = (c: ItemChange, v: number | string | null) =>
    c.field === 'unitPriceMinor' && typeof v === 'number' ? formatMoney(v, currency) : String(v ?? '');
  const detail = state.changes
    .map((c) => `${t('document.itemChanges.line', { position: c.position })} ${t(`document.itemChanges.field.${c.field}`)} ${value(c, c.from)} → ${value(c, c.to)}${c.blocked !== null ? ` (${t('document.itemChanges.blocked')})` : ''}`)
    .join('\n');

  return (
    <div className="documents-item-changes" role="status">
      <Tooltip content={<span style={{ whiteSpace: 'pre-line' }}>{detail}</span>}>
        <span className="documents-line-warn" tabIndex={0} aria-label={`${t('document.itemChanges.badge')}: ${detail}`}>
          <WarnTriangleGlyph size={16} /> {t('document.itemChanges.badge')}
        </span>
      </Tooltip>
      {takeable.length > 0 && (
        <button type="button" className="btn btn--secondary" onClick={() => void take()} disabled={busy}>
          {t('document.itemChanges.take')}
        </button>
      )}
      {restampable.map((c) => (
        <IconButton
          key={`restamp-${c.position}`}
          icon="refresh"
          small
          name={t('document.itemChanges.restamp')}
          context={t('document.itemChanges.restampContext', {
            position: c.position,
            unit: c.restamp?.unit ?? '',
            factor: c.restamp === undefined ? '' : c.restamp.unitDen === 1 ? String(c.restamp.unitNum) : `${c.restamp.unitNum}/${c.restamp.unitDen}`,
            price: c.restamp === undefined ? '' : formatMoney(c.restamp.priceMinor, currency),
          })}
          disabled={busy}
          onClick={() => void take(c.position)}
        />
      ))}
      {error !== null && <ErrorBanner error={error} />}
    </div>
  );
}
