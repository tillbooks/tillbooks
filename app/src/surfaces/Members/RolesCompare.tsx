/**
 * The roles side by side (US-A24.90, the owner's pick B of 23.12.2026): one line per area, one column per chosen role, each
 * cell the same word and the same menu as in an open role. «nur Unterschiede» keeps the areas where the shown roles read
 * differently. A pair that must not meet stands in its cell with the ways out of it.
 *
 * NOTHING IS WORKED OUT HERE. The words are `list_roles`' (`areaWords.ts`), a change is the same call as in the open role.
 * How many roles stand side by side follows the room; the rest stay chosen and return with it.
 */
import { Fragment, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { useWorkspaceId } from '../../app/workspace';
import { isErr } from '../../lib/client';
import { useI18n, useT, useTStrict } from '../../i18n';
import { useWidth } from '../../components/workspace/useWidth';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { ChevronDownGlyph, ChevronRightGlyph, StatusWarnGlyph } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { sideWords } from '../Settings/SodPairs';
import { AreaName, isNone } from './AreaWords';
import { RoleAreaMenu } from './RoleAreaMenu';
import { SingleActivities, type RoleAct } from './RoleDetail';
import {
  areaText,
  collected,
  conflictsByArea,
  pendingAreas,
  draftOf,
  pendingCount,
  saveOf,
  unread,
  roleLabel,
  tickChosen,
  wordChosen,
  type ActionCatalogue,
  type AreaEntry,
  type AreaState,
  type PendingRole,
  type RoleArea,
  type RoleDto,
} from './roleModel';

/** More words side by side than this are no comparison. */
export const MOST_ROLES = 6;
const AREA_WIDTH = 200;
/** «bearbeiten, verwalten» and its arrow on one line. */
const ROLE_WIDTH = 180;

/** How many roles have room beside the areas: two at least, also on a phone. */
export function rolesThatFit(width: number): number {
  return Math.min(MOST_ROLES, Math.max(2, Math.floor((width - AREA_WIDTH) / ROLE_WIDTH)));
}

/** Without a choice: the three roles most people have, a role with a conflict first; the owner's role holds everything and compares nothing. */
export function rolesToCompare(chosen: readonly unknown[], roles: readonly RoleDto[]): string[] {
  const known = chosen.filter((id): id is string => typeof id === 'string' && roles.some((r) => r.id === id));
  if (known.length > 0) return known;
  return roles
    .filter((r) => r.id !== 'owner')
    .map((r, i) => ({ id: r.id, i, conflict: (r.conflicts ?? []).length > 0 ? 1 : 0, people: r.memberCount }))
    .sort((a, b) => b.conflict - a.conflict || b.people - a.people || a.i - b.i)
    .slice(0, 3)
    .map((r) => r.id);
}

type SaveChange = { give: string[]; take: string[]; blocked: { before: string[]; after: string[] } | null };

export interface RolesCompareProps {
  /** Every role that is not archived. */
  roles: readonly RoleDto[];
  table: readonly AreaEntry[];
  catalogue: ActionCatalogue;
  busy: boolean;
  saveButton: boolean;
  chosen: readonly unknown[];
  onChosen: (roleIds: string[]) => void;
  onlyDifferences: boolean;
  /** The «n Konflikte» chip is on: the roles with a conflict stand first, beside the chosen ones. */
  onlyConflicts: boolean;
  pairLabel: (pair: string) => string;
  onAct: (role: RoleDto, act: RoleAct) => Promise<boolean>;
  onSave: (role: RoleDto, change: SaveChange) => Promise<boolean>;
  onOpenRole: (roleId: string) => void;
}

export function RolesCompare({ roles, table, catalogue, busy, saveButton, chosen, onChosen, onlyDifferences, onlyConflicts, pairLabel, onAct, onSave, onOpenRole }: RolesCompareProps) {
  const t = useT();
  const tStrict = useTStrict();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const [measure, width] = useWidth();
  /** A phone has no room for a column of its own: the choice of roles stands over the areas. */
  const [single, setSingle] = useState<{ roleId: string; area: RoleArea } | null>(null);
  const [pending, setPending] = useState<Readonly<Record<string, PendingRole>>>({});
  /** The blocked activities per role, read only while `access.action_rights` is on. */
  const [stored, setStored] = useState<Readonly<Record<string, readonly string[]>>>({});

  const nameOf = (role: RoleDto) => roleLabel(role, tStrict, role.id);
  const inConflict = onlyConflicts ? roles.filter((r) => (r.conflicts ?? []).length > 0).map((r) => r.id) : [];
  const picked = [...new Set([...inConflict, ...rolesToCompare(chosen, roles)])].slice(0, MOST_ROLES);
  const fit = rolesThatFit(width);
  const shown = picked.slice(0, fit).map((id) => roles.find((r) => r.id === id) as RoleDto);
  /** The roles whose blocked activities are read: the columns, and every role with changes that wait, shown or not. */
  const readKey = [...new Set([...shown.map((r) => r.id), ...Object.keys(pending)])].sort().join(' ');

  useEffect(() => {
    if (!catalogue.enabled || workspaceId === null) return undefined;
    let live = true;
    const ids = roles.filter((r) => !r.isFixed && readKey.split(' ').includes(r.id)).map((r) => r.id);
    void Promise.all(ids.map((roleId) => client.call('list_actions', { workspaceId, roleId }))).then((answers) => {
      if (!live) return;
      setStored(Object.fromEntries(answers.flatMap((a, i) => (isErr(a.body) ? [] : [[ids[i] as string, (a.body as unknown as { blocked?: readonly string[] }).blocked ?? []]]))));
    });
    return () => {
      live = false;
    };
  }, [catalogue.enabled, client, workspaceId, roles, readKey]);

  const drafts = Object.fromEntries(roles.map((role) => [role.id, draftOf(role, stored[role.id] ?? null, pending[role.id])]));
  const rightsOf = (role: RoleDto): ReadonlySet<string> => drafts[role.id]?.rights ?? new Set(role.capabilities);
  const blockedOf = (role: RoleDto): readonly string[] => drafts[role.id]?.blocked ?? stored[role.id] ?? [];
  const areaOfAction = useMemo(() => new Map(catalogue.actions.map((a) => [a.id, a.area])), [catalogue.actions]);
  const blockedIn = (role: RoleDto, area: RoleArea): number =>
    (drafts[role.id]?.blocked ?? null) === null
      ? (role.blockedByArea?.[area] ?? 0)
      : blockedOf(role).filter((id) => areaOfAction.get(id) === area).length;

  const columns = shown.map((role) => {
    const draft = drafts[role.id] ?? null;
    const states = draft === null ? (role.areas ?? []) : pendingAreas(draft.rights);
    return { role, name: nameOf(role), states: new Map(states.map((s) => [s.area, s])), conflicts: conflictsByArea(role, table, catalogue) };
  });
  const textIn = (column: (typeof columns)[number], area: RoleArea): string => {
    const state = column.states.get(area);
    return state === undefined ? '' : areaText(state, blockedIn(column.role, area), t);
  };
  /** What a role holds in an area, right by right: two roles may both read «teilweise» and hold different rights. */
  const heldIn = (column: (typeof columns)[number], entry: AreaEntry): string => {
    const rights = rightsOf(column.role);
    const off = blockedOf(column.role).filter((id) => areaOfAction.get(id) === entry.id).sort();
    return [textIn(column, entry.id), ...entry.rights.filter((r) => rights.has(r.id)).map((r) => r.id), ...off].join('|');
  };
  const lines = table.filter((entry) => !onlyDifferences || new Set(columns.map((c) => heldIn(c, entry))).size > 1);

  function collect(role: RoleDto, rights: Set<string>, blocked: string[] | null) {
    setPending((all) => {
      const next = collected(role, stored[role.id] ?? null, rights, blocked, all[role.id]);
      const { [role.id]: _gone, ...rest } = all;
      return next === null ? rest : { ...rest, [role.id]: next };
    });
  }
  const drop = (roleId: string) =>
    setPending((all) => {
      const { [roleId]: _gone, ...rest } = all;
      return rest;
    });

  function chooseRights(role: RoleDto, rights: Set<string>, act: RoleAct) {
    if (saveButton) collect(role, rights, drafts[role.id]?.blocked ?? null);
    else void onAct(role, act);
  }
  function chooseRight(role: RoleDto, right: string, on: boolean) {
    const next = new Set(rightsOf(role));
    if (on) next.add(right);
    else next.delete(right);
    chooseRights(role, next, { kind: 'rights', give: on ? [right] : [], take: on ? [] : [right], said: `${tStrict(`capability.${right}`)}: ${t(on ? 'members.area.given' : 'members.area.taken')}` });
  }
  function chooseAction(role: RoleDto, id: string, allowed: boolean) {
    const before = blockedOf(role);
    const after = allowed ? before.filter((b) => b !== id) : [...before, id];
    if (saveButton) collect(role, new Set(rightsOf(role)), after);
    else void onAct(role, { kind: 'blocked', before: [...before], after, said: `${sideWords(locale, id)}: ${t(allowed ? 'members.area.given' : 'members.area.taken')}` });
  }

  /** The ways out of the pairs that stand in this cell. While changes are collected the engine has not judged them yet. */
  function waysFor(role: RoleDto, pairs: readonly string[]): OverflowMenuItem[] {
    if ((drafts[role.id] ?? null) !== null) return [];
    const rights = rightsOf(role);
    return pairs.flatMap((pair) => {
      const group = t('members.roles.conflictIn', { pair: pairLabel(pair) });
      const parts = pair.split('+');
      const ways = parts.flatMap((part): OverflowMenuItem[] => {
        const isRight = rights.has(part);
        if (!isRight && stored[role.id] === undefined) return [];
        return [
          {
            key: `${pair}:${part}`,
            label: t('members.roles.takeRight', { right: isRight ? tStrict(`capability.${part}`) : sideWords(locale, part) }),
            group,
            groupTone: 'warn',
            onSelect: () => (isRight ? chooseRight(role, part, false) : chooseAction(role, part, false)),
          },
        ];
      });
      // Two single activities in one role: only single rights keep them apart, so the way there is offered.
      if (!catalogue.enabled && parts.some((part) => !rights.has(part))) {
        ways.push({
          key: `${pair}:off`,
          label: t('members.area.actionsOff'),
          glyph: <ChevronRightGlyph size={16} />,
          group,
          groupTone: 'warn',
          onSelect: () => navigate('/settings/zugriff?focus=access.action_rights'),
        });
      }
      return ways;
    });
  }

  /** Where there is no room for one more, a new role takes the last place on the screen: what was ticked is seen. */
  const place = picked.length < fit ? picked.length : fit - 1;
  const chooser = (
    <OverflowMenu
      label={t('members.compare.choose')}
      triggerClassName="role-compare__choose"
      triggerLabel={
        <>
          {picked.length > shown.length ? t('members.compare.chooseOf', { shown: shown.length, all: picked.length }) : t('members.compare.choose')}
          <ChevronDownGlyph size={16} aria-hidden="true" />
        </>
      }
      dense
      items={roles.map((role): OverflowMenuItem => {
        const on = picked.includes(role.id);
        return {
          key: role.id,
          label: nameOf(role),
          tick: on,
          stay: true,
          // One role is no comparison, and a seventh has no room anywhere.
          disabled: onlyConflicts || (on ? picked.length <= 2 : picked.length >= MOST_ROLES),
          onSelect: () => onChosen(on ? picked.filter((id) => id !== role.id) : [...picked.slice(0, place), role.id, ...picked.slice(place)]),
        };
      })}
    />
  );

  const span = columns.length + 1;
  const singleRole = single === null ? undefined : shown.find((r) => r.id === single.roleId);
  const waiting = shown.concat(roles.filter((r) => !shown.includes(r))).filter((r) => pending[r.id] !== undefined);

  return (
    <div className="role-compare" ref={measure}>
      <table className="role-compare__table" aria-label={t('members.compare.aria')}>
        <thead>
          <tr>
            <th scope="col" className="role-compare__area">
              {chooser}
            </th>
            {columns.map(({ role, name, conflicts }) => (
              <th key={role.id} scope="col">
                <button type="button" className="role-compare__role" onClick={() => onOpenRole(role.id)}>
                  <span>{name}</span>
                  {conflicts.size > 0 && <StatusWarnGlyph size={14} className="role-areas__warn" role="img" aria-label={t('members.roles.conflict')} aria-hidden={undefined} />}
                  {role.isFixed && <LockGlyph role="img" aria-label={t('members.roles.kind.fixed')} aria-hidden={undefined} />}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map((entry) => (
            <Fragment key={entry.id}>
              <tr>
                <th scope="row" className="role-compare__area">
                  <AreaName entry={entry} />
                </th>
                {columns.map((column) => {
                  const state: AreaState | undefined = column.states.get(entry.id);
                  if (state === undefined) return <td key={column.role.id} />;
                  const pairs = column.conflicts.get(entry.id) ?? [];
                  return (
                    <td key={column.role.id}>
                      {column.role.isFixed ? (
                        <span className={isNone(state) ? 'role-areas__word role-areas__word--none' : 'role-areas__word'}>{textIn(column, entry.id)}</span>
                      ) : (
                        <RoleAreaMenu
                          entry={entry}
                          state={state}
                          rights={rightsOf(column.role)}
                          blocked={blockedIn(column.role, entry.id)}
                          warn={pairs.length > 0}
                          ways={waysFor(column.role, pairs)}
                          roleName={column.name}
                          busy={busy}
                          onWord={(area, word) => chooseRights(column.role, wordChosen(area, word, rightsOf(column.role)), { kind: 'word', area, word })}
                          onTick={(area, tick, on) => chooseRights(column.role, tickChosen(area, tick, on, rightsOf(column.role)), { kind: 'tick', area, tick, on })}
                          onSingle={(area) => setSingle({ roleId: column.role.id, area })}
                        />
                      )}
                    </td>
                  );
                })}
              </tr>
              {single?.area === entry.id && singleRole !== undefined && (
                <tr className="role-compare__single">
                  <td colSpan={span}>
                    <SingleActivities
                      key={`${singleRole.id}:${entry.id}`}
                      entry={entry}
                      roleName={nameOf(singleRole)}
                      borrowed={table.find((e) => e.rights.some((r) => r.id === entry.readWith))}
                      rights={rightsOf(singleRole)}
                      catalogue={catalogue}
                      blocked={blockedOf(singleRole)}
                      ready={!catalogue.enabled || stored[singleRole.id] !== undefined}
                      busy={busy}
                      onRight={(right, on) => chooseRight(singleRole, right, on)}
                      onAction={(id, allowed) => chooseAction(singleRole, id, allowed)}
                      onClose={() => setSingle(null)}
                    />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
          {lines.length === 0 && (
            <tr>
              <td colSpan={span} className="role-compare__same">
                {t('members.compare.same')}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {waiting.map((role) => {
        const draft = drafts[role.id];
        if (draft === null || draft === undefined) return null;
        const count = pendingCount(draft.change, table);
        return (
          <div key={role.id} className="role-open__pending" role="group" aria-label={`${nameOf(role)}: ${t('members.roles.pendingAria')}`}>
            <span aria-live="polite">{`${nameOf(role)}: ${t(count === 1 ? 'members.roles.pendingOne' : 'members.roles.pendingMany', { count })}`}</span>
            <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => drop(role.id)}>
              {t('members.roles.discard')}
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy || unread(stored[role.id] ?? null, pending[role.id])}
              onClick={() => {
                void onSave(role, saveOf(draft, stored[role.id] ?? null)).then((done) => {
                  if (done) drop(role.id);
                });
              }}
            >
              {t('members.roles.save')}
            </button>
          </div>
        );
      })}
    </div>
  );
}
