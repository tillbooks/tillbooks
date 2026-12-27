/** A role's areas as plain words: what a person may do, and a fixed role, where nothing is to be chosen (S3). */
import { useT, useTStrict } from '../../i18n';
import { areaText, type AreaEntry, type AreaState } from './roleModel';

/** Whether an area reads «kein Zugang» with no tick beside it: such a word stands back. */
export function isNone(state: AreaState): boolean {
  return state.word === 'kein' && [state.export, state.verwalten].every((x) => x !== 'all' && x !== 'some');
}

/** The name of an area; its rights, by name, on hover. */
export function AreaName({ entry }: { entry: AreaEntry }) {
  const tStrict = useTStrict();
  return (
    <span className="role-areas__area" title={entry.rights.map((r) => tStrict(`capability.${r.id}`)).join('\n')}>
      {tStrict(`members.areaName.${entry.id}`)}
    </span>
  );
}

export function AreaWords({ areas, table, blocked, label }: { areas: readonly AreaState[]; table: readonly AreaEntry[]; blocked?: Readonly<Record<string, number>> | undefined; label: string }) {
  const t = useT();
  return (
    <ul className="role-areas" aria-label={label}>
      {areas.map((state) => {
        const entry = table.find((e) => e.id === state.area);
        return entry === undefined ? null : (
          <li key={state.area} className="role-areas__row">
            <AreaName entry={entry} />
            <span className={isNone(state) ? 'role-areas__word role-areas__word--none' : 'role-areas__word'}>{areaText(state, blocked?.[state.area] ?? 0, t)}</span>
          </li>
        );
      })}
    </ul>
  );
}
