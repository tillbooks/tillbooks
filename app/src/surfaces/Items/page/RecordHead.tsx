/** The record's head (COMPONENTS.md block 3): the name large, number, kind and state under it, then the fields a person pinned. */
import { useEffect, useRef, type RefObject } from 'react';

import { useI18n } from '../../../i18n';
import { FieldPlace, type FieldHand } from '../../../components/workspace/fields';
import type { Desk } from './desk';
import { fieldLabel, FieldValue } from './FieldValue';
import { InPlace } from './InPlace';
import { FIELD, type ItemField } from './itemFields';

/** Calls `onGone` when the element leaves the page under its sticky head, and when it comes back. */
export function useGone(ref: RefObject<HTMLElement | null>, onGone: (gone: boolean) => void): void {
  const tell = useRef(onGone);
  tell.current = onGone;
  useEffect(() => {
    const el = ref.current;
    if (el === null || typeof IntersectionObserver === 'undefined') return undefined;
    const watch = new IntersectionObserver(([entry]) => tell.current(entry!.isIntersecting === false && entry!.boundingClientRect.top < 100), { rootMargin: '-64px 0px 0px 0px' });
    watch.observe(el);
    return () => {
      watch.disconnect();
      tell.current(false);
    };
  }, [ref]);
}

export interface RecordHeadProps {
  desk: Desk;
  pinned: readonly string[];
  hand: FieldHand;
  onMove: (id: string, by: 1 | -1) => void;
  onGone: (gone: boolean) => void;
}

export function RecordHead({ desk, pinned, hand, onMove, onGone }: RecordHeadProps) {
  const { t } = useI18n();
  const title = useRef<HTMLHeadingElement | null>(null);
  useGone(title, onGone);
  const has = (id: string): ItemField | undefined => desk.fields.find((f) => f.id === id);
  const sub = (id: string, after?: string) => {
    const f = has(id);
    return f === undefined || (!desk.canEdit && f.value(desk.room) === '') ? null : <FieldValue key={id} desk={desk} field={f} after={after} placeholder={fieldLabel(t, id)} />;
  };
  const name = FIELD.get('base.name')!;
  const seen = useRef(desk.look());
  // Before a new item has its kind, one question stands there, not a sentence of two halves.
  const stock = desk.isNew && (desk.item.kind ?? null) === null ? undefined : has('base.stock_kept');
  return (
    <section className="ipage-head" aria-label={desk.item.name === '' ? t('item.new') : desk.item.name}>
      <h1 className="ipage-head__name" ref={title}>
        <InPlace
          key={desk.seat}
          label={fieldLabel(t, name.id)}
          value={name.value(desk.room)}
          placeholder={fieldLabel(t, name.id)}
          edit={desk.canEdit ? name.edit!(desk.room) : null}
          open={desk.isNew}
          onOpen={() => (seen.current = desk.look())}
          onStore={(patch) => desk.store(name, patch, seen.current)}
          onDropped={desk.isNew ? undefined : desk.say}
          onRefused={(why) => desk.refused(fieldLabel(t, name.id), why)}
        />
      </h1>
      <div className="ipage-head__sub">
        {sub('base.number')}
        <span className="ipage-head__pair">
          {sub('base.type', stock === undefined || (desk.item.kind ?? null) === null ? undefined : ',')}
          {stock === undefined ? null : sub('base.stock_kept')}
        </span>
        {sub('base.draft')}
      </div>
      <FieldPlace
        label={t('itemPage.firstFields')}
        hand={hand}
        onMove={onMove}
        fields={pinned.flatMap((id) => (has(id) === undefined ? [] : [{ id, label: fieldLabel(t, id) }]))}
        render={(f) => <FieldValue desk={desk} field={has(f.id)!} />}
      />
    </section>
  );
}
