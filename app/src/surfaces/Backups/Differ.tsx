/** Posted entries that read otherwise than in the backup. The books forbid that, so it stands above everything that changed. */
import { Link } from 'react-router-dom';

import { Tooltip } from '../../components/Tooltip';
import { WholeNumbers } from '../../components/WholeNumbers';
import { AlertGlyph, LockGlyph } from '../../components/states/glyphs';
import { formatDate, useT } from '../../i18n';
import { entryHref } from '../../lib/addresses';
import { differenceTexts, type Since } from './model';

export function Differ({ differ }: { differ: Since['postedDiffer'] }) {
  const t = useT();
  if (differ.total === 0) return null;
  const unlisted = differ.total - differ.entries.length;
  return (
    <section className="bkp-differ" role="alert">
      <p className="bkp-inline bkp-name">
        <AlertGlyph size={16} className="bkp-warn" />
        {t(`backups.differ.title.${differ.total === 1 ? 'one' : 'other'}`, { count: differ.total })}
        {differ.withheld !== undefined && (
          <Tooltip content={t('backups.withheld', { right: t(`capability.${differ.withheld}`) })}>
            <span className="bkp-dim bkp-inline" tabIndex={0}>
              <LockGlyph size={16} />
            </span>
          </Tooltip>
        )}
      </p>
      {differ.entries.length > 0 && (
        <ul className="bkp-differ-list">
          {differ.entries.map((entry) => {
            const name = [entry.number, formatDate(entry.date), entry.text].filter((x) => x !== null && x !== '').join(', ');
            const gone = entry.differences.some((d) => d.part === 'entry' && d.what === 'missing');
            return (
              <li key={entry.entryId}>
                {gone ? <span>{name}</span> : <Link className="link-inline" to={entryHref(entry.entryId)}>{name}</Link>}
                <ul className="bkp-dim">
                  {differenceTexts(t, entry).map((text, i) => (
                    <li key={i}>
                      <WholeNumbers text={text} />
                    </li>
                  ))}
                  {entry.more > 0 && <li>{t(`backups.differ.more.${entry.more === 1 ? 'one' : 'other'}`, { count: entry.more })}</li>}
                </ul>
              </li>
            );
          })}
          {unlisted > 0 && <li>{t(`backups.differ.moreEntries.${unlisted === 1 ? 'one' : 'other'}`, { count: unlisted })}</li>}
        </ul>
      )}
    </section>
  );
}
