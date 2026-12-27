/**
 * MergeModal, C00's survivor picker for a duplicate merge (spec C00 §6, US-C00.4).
 *
 * Two selected rows arrive here. The operator picks which one SURVIVES, sees the field-level diff
 * between them, and confirms. The confirm copy says the merge cannot be undone, because it cannot:
 * `merged_into_id` is one-way, and a wrong merge is repaired by creating a fresh contact rather than
 * by an un-merge. The surviving row is the confirmation; there is no toast. Two things are said and wait to be read: a head
 * office link that had been ended on the survivor stayed ended (owner, 24.12.2026), and the own fields in which the two
 * said something different, where the survivor's value stays (US-G00.10).
 *
 * A merge has ZERO financial effect (no posting, posted-document snapshots untouched), so nothing
 * here warns about the books: saying it might touch money would be false and would teach the
 * operator to distrust the warnings that are real.
 */
import { useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { formatMoney, useI18n } from '../../i18n';
import { Modal } from '../../components/Modal';
import { ErrorBanner } from '../../components/states';
import type { Err } from '../../lib/client';
import { labelFor, type FieldDefDto } from '../Customization/CustomFieldRow';
import { useOwnDefs } from '../Customization/ownFieldParts';
import { addressOf, idemKey, kindOf, type Contact } from './model';

export interface MergeModalProps {
  /** Exactly the two contacts the operator selected on the list. */
  pair: readonly [Contact, Contact];
  workspaceId: string;
  onClose: () => void;
  onMerged: () => void;
}

export function MergeModal({ pair, workspaceId, onClose, onMerged }: MergeModalProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const ownDefs = useOwnDefs(workspaceId, 'contact');
  const [survivorId, setSurvivorId] = useState(pair[0].id);
  const [error, setError] = useState<Err | null>(null);
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState<string[] | null>(null);

  const survivor = pair.find((c) => c.id === survivorId) as Contact;
  const source = pair.find((c) => c.id !== survivorId) as Contact;

  async function merge() {
    setSaving(true);
    setError(null);
    const resp = await client.call('contacts_merge', {
      workspaceId,
      sourceId: source.id,
      targetId: survivor.id,
      idempotencyKey: idemKey('merge'),
    });
    if (isErr(resp.body)) {
      setSaving(false);
      setError(resp.body);
      return;
    }
    const merged = (resp.body as { merged?: { headOfficeRelationsEnded?: { why?: string }[]; customFieldsNotMoved?: string[] } }).merged;
    const names = { source: source.name, target: survivor.name };
    const notes: string[] = [];
    if ((merged?.headOfficeRelationsEnded ?? []).some((e) => e.why === 'ended_before')) notes.push(t('contact.merge.headOfficeStaysEnded', names));
    // Named only to who may read the fields: without their names there is nothing to say.
    const ids = merged?.customFieldsNotMoved ?? [];
    // The names may not have answered yet when the merge has: then they are read now, before the dialog lets go.
    let defs = ownDefs;
    if (ids.length > 0 && defs === null) {
      const read = await client.call('list_field_defs', { workspaceId, entityKind: 'contact' }).catch(() => null);
      defs = read === null || isErr(read.body) ? [] : ((read.body.fieldDefs as FieldDefDto[] | undefined) ?? []);
    }
    const kept = ids.flatMap((id) => (defs ?? []).filter((d) => d.fieldDefId === id).map((d) => labelFor(d, locale)));
    if (kept.length > 0) notes.push(t('contact.merge.ownFieldsKept', { ...names, fields: kept.join(', ') }));
    setSaving(false);
    if (notes.length > 0) setSaid(notes);
    else done();
  }

  /** The list lets go of the two contacts, and this dialog with them: only once everything is said. */
  function done() {
    onMerged();
    onClose();
  }

  const footer = (
    <>
      <button type="button" className="btn btn--secondary" onClick={onClose}>
        {t('contact.cancel')}
      </button>
      <button type="button" className="btn btn--primary" disabled={saving} onClick={() => void merge()}>
        {t('contact.merge.action')}
      </button>
    </>
  );

  if (said !== null) {
    return (
      <Modal
        open
        onClose={done}
        title={t('contact.action.merge')}
        closeLabel={t('contact.close')}
        footer={<button type="button" className="btn btn--primary" onClick={done}>{t('contact.close')}</button>}
      >
        <div role="status">
          {said.map((note) => (
            <p className="ct-confirm-text" key={note}>{note}</p>
          ))}
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={t('contact.action.merge')}
      closeLabel={t('contact.close')}
      footer={footer}
    >
      <div className="ct-merge-body">
        {error !== null && <ErrorBanner error={error} message={priceMoves(error, t)} />}

        <fieldset className="ct-fieldset">
            <legend className="ct-field-label">{t('contact.merge.survivor')}</legend>
            {pair.map((c) => (
              <label key={c.id} className="ct-radio">
                <input
                  type="radio"
                  name="ct-survivor"
                  value={c.id}
                  checked={survivorId === c.id}
                  onChange={() => setSurvivorId(c.id)}
                />
                <span>{c.name}</span>
              </label>
            ))}
          </fieldset>

          {/* The field diff: what the survivor keeps, beside what the tombstone held. Rendered as a
              real table so a screen reader announces the pairing rather than two loose columns. */}
          <div className="scroll">
            <table className="ct-diff">
              <caption className="visually-hidden">{t('contact.merge.diffCaption')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('contact.merge.field')}</th>
                  <th scope="col">{t('contact.merge.keeps')}</th>
                  <th scope="col">{t('contact.merge.discards')}</th>
                </tr>
              </thead>
              <tbody>
                {diffRows(survivor, source, t).map((row) => (
                  <tr key={row.label}>
                    <th scope="row">{row.label}</th>
                    <td>{row.keeps}</td>
                    <td className="ct-diff-old">{row.discards}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="ct-confirm-text">
            {t('contact.merge.confirm', { source: source.name, target: survivor.name })}
          </p>
      </div>
    </Modal>
  );
}

/** The engine names the prices a refused merge would move; the banner says the first three. */
function priceMoves(error: Err, t: (k: string, v?: Record<string, string>) => string): string | undefined {
  type Side = { priceMinor: number; currency: string } | { error: string };
  const prices = error.error === 'price_change_needs_approval' ? (error.prices as { itemName: string; before: Side; after: Side }[] | undefined) : undefined;
  if (prices === undefined || prices.length === 0) return undefined;
  const money = (p: Side) => ('error' in p ? '–' : formatMoney(p.priceMinor, p.currency));
  const named = prices.slice(0, 3).map((p) => t('contact.merge.priceMove', { item: p.itemName, before: money(p.before), after: money(p.after) }));
  return t('contact.merge.priceMoves', { prices: named.join(', ') + (prices.length > 3 ? ' …' : '') });
}

/** The comparable facts, as label plus the two values. A blank value renders as a dash, not "null". */
function diffRows(survivor: Contact, source: Contact, t: (k: string, v?: Record<string, string>) => string) {
  const a = addressOf(survivor as unknown as Record<string, unknown>);
  const b = addressOf(source as unknown as Record<string, unknown>);
  const dash = '–';
  const show = (v: string | null | undefined) => (v == null || v === '' ? dash : v);
  return [
    { label: t('contact.name'), keeps: show(survivor.name), discards: show(source.name) },
    {
      label: t('contact.kindLabel'),
      keeps: t(`contact.kind.${kindOf(survivor)}`),
      discards: t(`contact.kind.${kindOf(source)}`),
    },
    { label: t('contact.vatNumber'), keeps: show(survivor.vatNumber), discards: show(source.vatNumber) },
    { label: t('contact.email'), keeps: show(survivor.email), discards: show(source.email) },
    { label: t('contact.city'), keeps: show(a.city), discards: show(b.city) },
  ];
}
