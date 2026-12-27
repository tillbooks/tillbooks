/**
 * The containers missing on an invoice draft (the owner's pick of 26.12.2026): «In the head», a chip that counts them, the list
 * below it and the same act in the window of Ausstellen; or, one person's own choice, «In the table», pale where they would stand.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';

import { FloatingCard } from '../../../components/FloatingCard';
import { VOCABULARY, WarnTriangleGlyph } from '../../../components/icons';
import { Tooltip } from '../../../components/Tooltip';
import { useT } from '../../../i18n';
import { NavIcon } from '../../../app/nav-icons';
import { amountText } from './figures';
import { Ib } from './parts';
import type { AddedContainers, MissingContainers } from './useMissingContainers';

const AddGlyph = VOCABULARY.add.glyph;
const EditGlyph = VOCABULARY.edit.glyph;

type T = ReturnType<typeof useT>;
export const missingWords = (t: T, n: number): string => t(n === 1 ? 'beleg.containers.missingOne' : 'beleg.containers.missing', { n });
/** «5 Harass 12er ergänzt», or how many there were of several kinds. */
export function addedWords(t: T, added: AddedContainers): string {
  const only = added.length === 1 ? added[0] : undefined;
  return only !== undefined ? t('beleg.containers.addedOne', { n: only.qty, name: only.itemName ?? '' }) : t('beleg.containers.added', { n: added.reduce((n, a) => n + a.qty, 0) });
}

export interface AddProps {
  /** Null: this person may not edit it. */
  onAdd: (() => Promise<void>) | null;
  /** The press of somebody who may not. */
  onDenied: () => void;
}

export function AddButton({ onAdd, onDenied, primary = false, focus }: AddProps & { primary?: boolean; focus?: RefObject<HTMLButtonElement | null> }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const press = () => {
    if (onAdd === null) return onDenied();
    if (busy) return;
    setBusy(true);
    void onAdd().finally(() => alive.current && setBusy(false));
  };
  return (
    <Tooltip content={onAdd === null ? t('beleg.containers.denied') : null}>
      <button ref={focus} type="button" className={`btn ${primary ? 'btn--primary' : 'btn--secondary'} beleg-add`} aria-disabled={onAdd === null || undefined} aria-busy={busy || undefined} onClick={press}>
        {t('beleg.containers.add')}
      </button>
    </Tooltip>
  );
}

const amount = (minor: number | null) => (minor === null ? '–' : amountText(minor));

export function ContainersCard({ missing, open, anchor, phone, onClose, ...add }: AddProps & { missing: MissingContainers; open: boolean; anchor: RefObject<HTMLButtonElement | null>; phone: boolean; onClose: (back: boolean) => void }) {
  const t = useT();
  const card = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (open) button.current?.focus({ preventScroll: true });
  }, [open]);
  // On a phone the card stands in the page under its chip: it closes by the same presses as the one that floats.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open || !phone) return undefined;
    const press = (e: Event) => e.target instanceof Node && !card.current?.contains(e.target) && !anchor.current?.contains(e.target) && close.current(false);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close.current(true);
    document.addEventListener('pointerdown', press);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', press);
      document.removeEventListener('keydown', key);
    };
  }, [open, phone, anchor]);
  const body = (
    <>
      <div className="beleg-containers-rows" role="table" aria-label={t('beleg.containers.title')}>
        {missing.containers.map((c) => (
          <div key={c.itemId} role="row">
            <span role="cell" className="t-num">{c.qty}</span>
            <span role="cell">{c.itemName}</span>
            <span role="cell" className="t-num">{amount(c.amountMinor)}</span>
          </div>
        ))}
        <div role="row" className="is-total">
          <span role="cell" />
          <span role="cell">{t('beleg.containers.total', { currency: missing.currency })}</span>
          <span role="cell" className="t-num">{amount(missing.amountMinor)}</span>
        </div>
      </div>
      <div className="beleg-containers-act">
        <AddButton {...add} primary focus={button} />
      </div>
    </>
  );
  if (phone)
    return open ? (
      <div ref={card} className="beleg-pop beleg-containers" role="dialog" aria-label={t('beleg.containers.title')}>
        {body}
      </div>
    ) : null;
  return (
    <FloatingCard open={open} dialog aria-label={t('beleg.containers.title')} anchorRef={anchor} cardRef={card} align="start" follow estimate={200} onDismiss={() => onClose(false)} onLeave={(by) => onClose(by === 'escape')} className="beleg-pop beleg-containers">
      {body}
    </FloatingCard>
  );
}

/** The same in the window of Ausstellen, between the facts and the booking. */
export function ContainersStrip({ count, ...add }: AddProps & { count: number }) {
  const t = useT();
  return (
    <div className="beleg-containers-strip">
      <span>
        <WarnTriangleGlyph size={16} />
        {missingWords(t, count)}
      </span>
      <AddButton {...add} />
    </div>
  );
}

/** «By itself» (`containers.follow` = on): the crate says that this number follows the goods, the pencil that somebody set it. */
export function FollowMark({ state, onPress }: { state: 'follows' | 'hand'; onPress: () => void }) {
  const t = useT();
  const follows = state === 'follows';
  return (
    <Ib name={t(follows ? 'beleg.containers.follows' : 'beleg.containers.byHand')} tip={t(follows ? 'beleg.containers.follows' : 'beleg.containers.byHandTip')} className={`is-small beleg-follow${follows ? '' : ' is-hand'}`} onClick={onPress}>
      {follows ? <NavIcon name="containers" size={16} /> : <EditGlyph size={16} />}
    </Ib>
  );
}

export interface MissingRowsProps extends AddProps {
  missing: MissingContainers;
  onAddOne: (itemId: string) => Promise<void>;
}

/** «In the table» (`documents.missing_containers` = table): the lines that are missing, pale, at the end of the positions. */
export function MissingRows({ missing, onAddOne, phone, ...add }: MissingRowsProps & { phone: boolean }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const one = (itemId: string) => {
    if (busy) return;
    setBusy(true);
    void onAddOne(itemId).finally(() => alive.current && setBusy(false));
  };
  const plus = (itemId: string, name: string | null) =>
    add.onAdd !== null && (
      <Ib name={t('beleg.containers.addOne', { name: name ?? '' })} aria-disabled={busy || undefined} onClick={() => one(itemId)}>
        <AddGlyph size={16} />
      </Ib>
    );
  const words = missingWords(t, missing.count);
  return (
    <div className="beleg-lacks" role="group" aria-label={t('beleg.containers.title')}>
      {missing.containers.map((c) =>
        phone ? (
          <div key={c.itemId} className="beleg-lw beleg-lack">
            <div className="beleg-prow">
              <NavIcon name="containers" size={16} />
              <span className="beleg-prow-open">
                <span className="beleg-prow-1">
                  <span>{c.itemName}</span>
                  <span className="t-num t-money">{amount(c.amountMinor)}</span>
                </span>
                <span className="beleg-prow-2 t-num">
                  {c.qty} × {amount(c.unitMinor)}
                </span>
              </span>
              {plus(c.itemId, c.itemName)}
            </div>
          </div>
        ) : (
          <div key={c.itemId} className="beleg-lw is-line beleg-lack">
            <div className="beleg-ln">
              <span className="beleg-lead">
                <NavIcon name="containers" size={16} />
              </span>
              <span className="beleg-grow">{c.itemName}</span>
              <span className="beleg-mks" />
              <span className="t-num is-figure">{c.qty}</span>
              <span className="beleg-cell" />
              <span className="t-num is-figure">{amount(c.unitMinor)}</span>
              <span className="beleg-amt beleg-priced">
                <span className="t-num t-money">{amount(c.amountMinor)}</span>
              </span>
              <span className="beleg-acts">{plus(c.itemId, c.itemName)}</span>
            </div>
          </div>
        ),
      )}
      {phone ? (
        <div className="beleg-lacks-foot">
          <span>
            <WarnTriangleGlyph size={16} />
            {words}
          </span>
          <AddButton {...add} />
        </div>
      ) : (
        <div className="beleg-lw is-line beleg-lacks-total">
          <div className="beleg-ln">
            <span className="beleg-lead">
              <WarnTriangleGlyph size={16} />
            </span>
            <span className="beleg-grow">
              {words}
              <AddButton {...add} />
            </span>
            <span className="beleg-mks" />
            <span />
            <span />
            <span />
            <span className="beleg-amt beleg-priced">
              <span className="t-num t-money">{amount(missing.amountMinor)}</span>
            </span>
            <span className="beleg-acts" />
          </div>
        </div>
      )}
    </div>
  );
}
