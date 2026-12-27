import { LockGlyph } from '../../../../components/states/glyphs';
import { Tooltip } from '../../../../components/Tooltip';
import { useT } from '../../../../i18n';

/** An act this person has no right to (S29): it stays where it is, with a padlock, and the hover says which right it needs. */
export function Locked({ act, tall = false }: { act: string; /** As high as the button it stands in for. */ tall?: boolean }) {
  const t = useT();
  return (
    <Tooltip content={t('itemLager.needsRight', { right: t('capability.manage_master_data') })}>
      <button type="button" className={`btn btn--secondary${tall ? '' : ' btn--sm'} ip-locked`} aria-disabled="true">
        <LockGlyph size={14} />
        {act}
      </button>
    </Tooltip>
  );
}
