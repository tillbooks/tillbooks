/**
 * One area of one role as a word that opens its choices: the area's words, the two ticks beside them, the way to its single
 * activities. The same control in an open role (`RoleDetail`) and in a cell of the comparison (`RolesCompare`), so a word
 * is changed in one way. A pair of rights that must not meet leads the menu with the ways out of it (US-A24.90).
 */
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { ChevronDownGlyph, ChevronRightGlyph, StatusWarnGlyph } from '../../components/icons';
import { useT, useTStrict } from '../../i18n';
import { isNone } from './AreaWords';
import { areaText, type AreaEntry, type AreaState, type AreaWord, type RoleArea, type Tick } from './roleModel';

export interface RoleAreaMenuProps {
  entry: AreaEntry;
  state: AreaState;
  rights: ReadonlySet<string>;
  /** How many single activities of the area the role blocks. */
  blocked: number;
  /** The area stands in a conflict of this role. */
  warn: boolean;
  /** The ways out of the conflict, before the words. */
  ways?: readonly OverflowMenuItem[];
  /** In the comparison: whose word this is, over the menu and in the trigger's name. */
  roleName?: string;
  busy: boolean;
  onWord: (area: RoleArea, word: AreaWord) => void;
  onTick: (area: RoleArea, tick: Tick, on: boolean) => void;
  onSingle: (area: RoleArea) => void;
}

export function RoleAreaMenu({ entry, state, rights, blocked, warn, ways = [], roleName, busy, onWord, onTick, onSingle }: RoleAreaMenuProps) {
  const t = useT();
  const tStrict = useTStrict();
  const area = tStrict(`members.areaName.${entry.id}`);
  const text = areaText(state, blocked, t);
  const held = entry.rights.filter((r) => rights.has(r.id)).length;
  const items: OverflowMenuItem[] = [
    ...ways,
    ...state.choices.map((word, i): OverflowMenuItem => ({
      key: word,
      label: t(`members.word.${word}`),
      checked: state.word === word,
      rule: i === 0 && ways.length > 0,
      onSelect: () => {
        if (state.word !== word) onWord(entry.id, word);
      },
    })),
    ...entry.ticks.map((tick, i): OverflowMenuItem => {
      const on = state[tick];
      return {
        key: tick,
        label: t(`members.step.${tick}`),
        tick: on === 'all' ? true : on === 'some' ? 'mixed' : false,
        rule: i === 0,
        onSelect: () => onTick(entry.id, tick, on !== 'all'),
      };
    }),
    {
      key: 'single',
      label: t('members.area.singleOf', { held, all: entry.rights.length }),
      glyph: <ChevronRightGlyph size={16} />,
      rule: true,
      onSelect: () => onSingle(entry.id),
    },
  ];
  const where = roleName === undefined ? area : `${area}, ${roleName}`;
  return (
    <OverflowMenu
      label={`${where}: ${text}${warn ? `, ${t('members.roles.conflict')}` : ''}`}
      heading={roleName === undefined ? undefined : where}
      disabled={busy}
      className="role-areas__menu"
      triggerClassName={isNone(state) ? 'role-areas__word role-areas__word--none' : 'role-areas__word'}
      triggerLabel={
        <>
          {warn && <StatusWarnGlyph size={16} className="role-areas__warn" aria-hidden="true" />}
          <span>{text}</span>
          <ChevronDownGlyph size={16} aria-hidden="true" />
        </>
      }
      dense
      items={items}
    />
  );
}
