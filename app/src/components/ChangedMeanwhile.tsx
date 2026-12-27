/**
 * Under a field of a stored record that somebody else has changed since the form opened: what stands there now, and one
 * button that takes it. The typed value stays until then, because it is the only one that could be lost
 * (docs/planning/lane-rulings/one-product/kept-changes.md, section 2).
 */
import { flushSync } from 'react-dom';

import { useT } from '../i18n';

export function ChangedMeanwhile({ now, onTake }: { /** The stored value as the form would show it; '' is none. */ now: string; onTake: () => void }) {
  const t = useT();
  const said = now === '' ? t('shell.kept.emptiedMeanwhile') : t('shell.kept.changedMeanwhile', { value: now });
  return (
    <span role="status">
      {said}{' '}
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        // Several can stand in one form: each says what it takes.
        aria-label={`${t('shell.kept.take')}: ${now === '' ? said : now}`}
        onClick={(event) => {
          // The line goes with the click: the focus goes to the field it stood under.
          const field = event.currentTarget.closest('.form-row, [data-changed-group]')?.querySelector<HTMLElement>('input, textarea, button[role="combobox"], button[aria-haspopup]');
          // Drawn before the focus: a field with a list keeps the text it held when it was entered.
          flushSync(onTake);
          field?.focus();
        }}
      >
        {t('shell.kept.take')}
      </button>
    </span>
  );
}
