/**
 * start-1 (`access.menu_by_role = padlock`): the padlock on a page this person cannot open, where its count would stand.
 * Under the default such a page is not in the menu at all, so this renders nothing. The words are for a reader; the
 * page itself says what is missing.
 */
import { useT } from '../i18n';
import { LockGlyph } from '../components/states/glyphs';
import { useRailOptional } from './nav-prefs';
import './LockMark.css';

/** Whether `navId` stands in the menu with its padlock. */
export function useLockShown(navId: string | undefined): boolean {
  const rail = useRailOptional();
  return navId !== undefined && rail !== null && rail.showLocked && rail.locked.has(navId);
}

export function LockMark({ navId, className = 'rail-count lock-mark' }: { navId: string | undefined; className?: string }) {
  const t = useT();
  if (!useLockShown(navId)) return null;
  return (
    <span className={className} data-locked="">
      <LockGlyph size={14} />
      <span className="visually-hidden">{t('states.permission.title')}</span>
    </span>
  );
}
