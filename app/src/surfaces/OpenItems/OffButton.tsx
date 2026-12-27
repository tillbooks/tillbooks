/**
 * An act that is not possible right now: where it will be, dashed, with its cause on hover and focus. A padlock when the
 * cause is a missing right. It stays focusable, so the cause reaches the keyboard and a screen reader too.
 */
import { Tooltip } from '../../components/Tooltip';
import { LockGlyph } from '../../components/states/glyphs';
import './PayLine.css';

export function OffButton({ label, reason, lock = false, bare = false, tall = false, brass = false }: { label: string; reason: string; lock?: boolean; /** The padlock alone, on a phone; its word stays for a reader. */ bare?: boolean; /** Beside fields: as high as the button it stands in for. */ tall?: boolean; /** It stands in for the button that posts. */ brass?: boolean }) {
  return (
    <Tooltip content={reason}>
      <button type="button" className={bare ? 'btn btn--ghost btn--icon btn--sm oi-off-icon' : `btn${tall ? '' : ' btn--sm'} oi-off${brass ? ' oi-off--brass' : ''}`} aria-disabled="true">
        {lock && <LockGlyph size={bare ? 16 : 14} />}
        {bare ? <span className="visually-hidden">{label}</span> : label}
      </button>
    </Tooltip>
  );
}
