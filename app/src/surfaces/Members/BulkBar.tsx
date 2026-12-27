/**
 * The bar for several ticked people (US-A24.88, the owner's pick S2 «Leiste im Kopf» of 23.12.2026): one role, one last
 * day or a pause for all of them, as ONE act with one undo (`set_members`, all or nothing). It stands in the head strip of
 * the list, or at its foot (`admin.bulk_bar`). What it changes, it changes at once; the words are the acts themselves.
 */
import { useT } from '../../i18n';
import { usePhone } from '../Journal/usePhone';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { ChevronDownGlyph, VOCABULARY } from '../../components/icons';

const PauseGlyph = VOCABULARY.pause.glyph;
const ResumeGlyph = VOCABULARY.resume.glyph;

export interface BulkBarProps {
  count: number;
  roles: readonly { id: string; label: string }[];
  /** The role all of them hold, or null when they differ. */
  commonRole: string | null;
  /** Everyone ticked is paused: the act is the way back. */
  allPaused: boolean;
  /** Somebody ticked has a last day: it can be taken away for all. */
  anyDated: boolean;
  busy: boolean;
  onRole: (roleId: string) => void;
  onDate: (iso: string | null) => void;
  onPause: (paused: boolean) => void;
  onClear: () => void;
}

export function BulkBar({ count, roles, commonRole, allPaused, anyDated, busy, onRole, onDate, onPause, onClear }: BulkBarProps) {
  const t = useT();
  /** A phone's bar is one line too: the count alone, the acts as their signs. */
  const phone = usePhone();
  const Glyph = allPaused ? ResumeGlyph : PauseGlyph;
  return (
    <div className="members-bulk" role="group" aria-label={t('members.bulk.aria')}>
      <span className="members-bulk__count" aria-live="polite">
        {phone ? (
          <>
            <span aria-hidden="true">{count}</span>
            <span className="visually-hidden">{t('members.bulk.count', { count })}</span>
          </>
        ) : (
          t('members.bulk.count', { count })
        )}
      </span>
      <OverflowMenu
        label={t('members.bulk.role')}
        disabled={busy}
        triggerClassName="btn btn--secondary btn--sm members-bulk__act"
        triggerLabel={
          <>
            {t(phone ? 'members.column.role' : 'members.bulk.role')}
            <ChevronDownGlyph size={16} aria-hidden="true" />
          </>
        }
        dense
        items={roles.map((r) => ({ key: r.id, label: r.label, checked: commonRole === r.id, onSelect: () => onRole(r.id) }))}
      />
      <DateField
        value={null}
        ariaLabel={t('members.bulk.date')}
        placeholder={t('members.bulk.date')}
        disabled={busy}
        className="members-bulk__date"
        onChange={(iso) => {
          if (iso !== null) onDate(iso);
        }}
      />
      {anyDated && !phone && (
        <button type="button" className="btn btn--secondary btn--sm members-bulk__act" disabled={busy} onClick={() => onDate(null)}>
          {t('members.detail.unlimited')}
        </button>
      )}
      <button type="button" className="btn btn--secondary btn--sm members-bulk__act members-bulk__pause" disabled={busy} onClick={() => onPause(!allPaused)}>
        <span>{t(allPaused ? 'members.detail.resume' : 'members.detail.pause')}</span>
        <Glyph size={16} aria-hidden="true" />
      </button>
      <span className="members-bulk__space" />
      <IconButton icon="close" small name={t('members.bulk.clear')} context="" onClick={onClear} />
    </div>
  );
}
