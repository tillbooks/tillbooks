/** One field of the item: its value in place, a door to where it is worked out, or plain text; and the small sheets built from them. */
import { useEffect, useRef, type ReactNode } from 'react';

import { useI18n } from '../../../i18n';
import { IconButton } from '../../../components/IconButton';
import { LockGlyph } from '../../../components/states/glyphs';
import type { Desk } from './desk';
import { InPlace } from './InPlace';
import type { ItemField } from './itemFields';

export const fieldLabel = (t: Desk['room']['t'], id: string): string => t(`itemPage.field.${id}`);

export function FieldValue({ desk, field, after, placeholder, className }: { desk: Desk; field: ItemField; after?: string; placeholder?: string; className?: string }) {
  const { t } = useI18n();
  const seen = useRef(desk.look());
  const label = fieldLabel(t, field.id);
  if (field.cost === true && desk.costs !== 'yes')
    return desk.costs === 'wait' ? (
      <span className="ip">&nbsp;</span>
    ) : (
      <span className="ip ip--locked">
        <LockGlyph size={16} aria-hidden="true" />
        {t('itemPage.noAccess')}
      </span>
    );
  const unsure = desk.room.unsure[field.id];
  if (unsure !== undefined) return <span className="ip ip--locked">{unsure === 'wait' ? '\u00a0' : t('itemPage.unread')}</span>;
  const value = field.value(desk.room);
  const open = field.door === undefined ? null : desk.door(field.door);
  if (open !== null)
    return (
      <span className={`ip ${className ?? ''}`}>
        <button type="button" className={`ip__text ip__open${value === '' ? ' is-empty' : ''}`} aria-label={value === '' ? label : `${label}: ${value}`} data-door="" onClick={open}>
          {value === '' ? '–' : value}
        </button>
      </span>
    );
  const locked = !desk.canEdit || (field.id === 'base.draft' && desk.item.archived === true);
  // The number a new item will get stands grey in its empty field; a reader hears what it is.
  const coming = field.id === 'base.number' && value === '' ? desk.room.nextNumber : '';
  const said = `${desk.seat}-coming-number`;
  const at = (
    <InPlace
      key={`${desk.seat}-${field.id}`}
      label={label}
      value={value}
      edit={locked ? null : (field.edit?.(desk.room) ?? null)}
      onOpen={() => (seen.current = desk.look())}
      onStore={(patch) => desk.store(field, patch, seen.current)}
      onDropped={desk.say}
      onRefused={(why) => desk.refused(label, why)}
      after={after}
      placeholder={coming !== '' ? coming : placeholder}
      describedBy={coming !== '' ? said : undefined}
      className={className}
    />
  );
  // Always the same shape, so a field being typed in keeps its caret when the number comes in.
  return field.id !== 'base.number' ? (
    at
  ) : (
    <>
      {at}
      {coming === '' ? null : (
        <span id={said} hidden>
          {t('item.skuNext', { number: coming })}
        </span>
      )}
    </>
  );
}

/** A card of a tab. */
export function Card({ title, children, bare = false }: { title?: string; children: ReactNode; bare?: boolean }) {
  return (
    <section className={`ipage-card${bare ? ' ipage-card--bare' : ''}`} aria-label={title}>
      {title === undefined ? null : <h2 className="ipage-card__title">{title}</h2>}
      {children}
    </section>
  );
}

/** Without the right to costs their fields are not offered. */
export const seen = (desk: Desk, fields: readonly ItemField[]): ItemField[] => fields.filter((f) => f.cost !== true || desk.costs !== 'no');

/** Names left, values right, two beside each other where there is room; each with its pin for the first page. */
export function FieldSheet({ desk, fields }: { desk: Desk; fields: readonly ItemField[] }) {
  const { t } = useI18n();
  // The panel takes width and the page breaks anew: the field it is about stays in sight.
  const open = useRef<HTMLDivElement | null>(null);
  const { changesOf } = desk;
  useEffect(() => {
    if (changesOf === null) return undefined;
    const frame = requestAnimationFrame(() => open.current?.scrollIntoView?.({ block: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [changesOf]);
  return (
    <div className="ipage-sheet">
      {seen(desk, fields).map((f) => {
        const label = fieldLabel(t, f.id);
        const on = desk.pinned(f.id);
        const changes = desk.changes(f.id);
        return (
          <div className={`ipage-sheet__row${changesOf === f.id ? ' is-open' : ''}`} key={f.id} ref={changesOf === f.id ? open : undefined}>
            <span className="ipage-sheet__label">{label}</span>
            <FieldValue desk={desk} field={f} />
            {changes === null ? null : <IconButton icon="history" small className="ipage-pin ipage-changes" context={label} aria-pressed={changesOf === f.id} onClick={changes} />}
            {f.id === 'base.name' ? null : <IconButton icon="pin" small className="ipage-pin" name={t(on ? 'itemPage.unpin' : 'itemPage.pin')} context={label} aria-pressed={on} onClick={() => desk.pin(f.id, !on)} />}
          </div>
        );
      })}
    </div>
  );
}
