/**
 * The Rollen list (US-A24.29, the owner's pick A of 23.12.2026): one line per role, what it approves, who changed it last;
 * a role opens below its own line (`RoleDetail`). The columns are the picked page's; what the engine does not know is blank.
 */
import { useMemo } from 'react';

import { useT, useTStrict } from '../../i18n';
import { useHasRoom, usePhone } from '../Journal/usePhone';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { EmptyState } from '../../components/states';
import { HeaderFilterButton, useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import { StatusWarnGlyph } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { bookDayOf } from '../../lib/bookDay';
import { swissDay } from './MemberDetail';
import { RoleDetail, type RoleAct } from './RoleDetail';
import { actorLabel, approvesIn, roleLabel, type ActionCatalogue, type AreaEntry, type MemberDto, type RoleDto } from './roleModel';

export interface RolesPanelProps {
  /** This tab is open: the gear offers its columns. */
  listed: boolean;
  roles: readonly RoleDto[];
  table: readonly AreaEntry[];
  members: readonly MemberDto[];
  catalogue: ActionCatalogue;
  busy: boolean;
  search: string;
  onClearSearch: () => void;
  onlyConflicts: boolean;
  openRole: string | null;
  onOpenRole: (roleId: string | null) => void;
  /** The role just created: it stands first and its name takes the focus. */
  freshRole: string | null;
  saveButton: boolean;
  pairLabel: (pair: string) => string;
  onAct: (role: RoleDto, act: RoleAct) => Promise<boolean>;
  onSave: (role: RoleDto, change: Parameters<Parameters<typeof RoleDetail>[0]['onSave']>[0]) => Promise<boolean>;
  onPeople: (roleId: string) => void;
  onCopy: (roleId: string) => void;
  onViewAs?: ((roleId: string) => void) | undefined;
  onArchive: (role: RoleDto) => void;
}

export function RolesPanel(props: RolesPanelProps) {
  const { roles, table, members, catalogue, busy, search, onlyConflicts, openRole, freshRole } = props;
  const t = useT();
  const tStrict = useTStrict();
  const narrow = usePhone();
  const [measureWide, wide] = useHasRoom(1020);
  /** With little room a line keeps the name, the people and what the role approves; the open role has the rest. */
  const [measureRoom, room] = useHasRoom(780);

  const nameOf = (role: RoleDto) => roleLabel(role, tStrict, role.id);
  const kindOf = (role: RoleDto) => t(role.isFixed ? 'members.roles.kind.fixed' : role.isBuiltin ? 'members.roles.kind.standard' : 'members.roles.kind.own');
  const approves = (role: RoleDto): string => {
    const areas = approvesIn(role, table);
    return areas === 'all' ? t('members.roles.approvesAll') : areas.map(({ area, part }) => (part ? t('members.roles.approvesPart', { area: tStrict(`members.areaName.${area}`) }) : tStrict(`members.areaName.${area}`))).join(', ');
  };
  const changed = (role: RoleDto): string =>
    role.changedAt === undefined ? '' : [actorLabel(role.changedBy, members, t), swissDay(bookDayOf(role.changedAt))].filter((x) => x !== '').join(', ');

  const wanted = search.trim().toLowerCase();
  const visible = useMemo(
    () =>
      roles.filter(
        (r) =>
          !r.archived &&
          (!onlyConflicts || (r.conflicts ?? []).length > 0) &&
          (wanted === '' || nameOf(r).toLowerCase().includes(wanted) || approves(r).toLowerCase().includes(wanted)),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roles, onlyConflicts, wanted, table],
  );

  const headColumns: HeaderColumn<RoleDto>[] = [
    { key: 'role', label: t('members.column.role'), kind: 'text', value: nameOf },
    ...(room ? [{ key: 'kind', label: t('members.roles.column.kind'), kind: 'text', value: kindOf } satisfies HeaderColumn<RoleDto>] : []),
    { key: 'people', label: t('members.tab.members'), kind: 'number', value: (r) => r.memberCount, align: 'end' },
    { key: 'approves', label: t('members.roles.column.approves'), kind: 'text', value: approves },
    ...(room ? [{ key: 'changed', label: t('members.roles.column.changed'), kind: 'date', value: (r) => r.changedAt ?? '' } satisfies HeaderColumn<RoleDto>] : []),
  ];
  const chosen = useColumnChoice({ id: 'members.roles', columns: headColumns, rowNames: ['role'], off: narrow, listed: props.listed });
  const head = useHeaderFilter(visible, chosen.of(headColumns), { id: 'members.roles', clears: chosen.has });
  // The role just created stands first until the next one opens: it is what the person is working on.
  const rows = freshRole === null ? head.rows : [...head.rows.filter((r) => r.id === freshRole), ...head.rows.filter((r) => r.id !== freshRole)];

  const nameCell = (role: RoleDto) => (
    <span className="members-person">
      <span className="members-person__name" title={nameOf(role)}>
        {nameOf(role)}
      </span>
      {!room && !narrow && role.isFixed && (
        <span className="members-pill--fixed" title={t('members.roles.kind.fixed')}>
          <LockGlyph role="img" aria-label={t('members.roles.kind.fixed')} aria-hidden={undefined} />
        </span>
      )}
      {(role.conflicts ?? []).length > 0 && (
        <span className="members-conflict-mark">
          <StatusWarnGlyph size={16} />
          <span className="members-conflict-mark__word">{t('members.roles.conflict')}</span>
        </span>
      )}
    </span>
  );
  const fixedMark = (role: RoleDto) =>
    role.isFixed ? (
      <span className="members-pill--fixed" title={role.id}>
        <LockGlyph />
        {t('members.roles.kind.fixed')}
      </span>
    ) : (
      kindOf(role)
    );

  const columns: DataTableColumn<RoleDto>[] = narrow
    ? [
        {
          key: 'role',
          header: t('members.column.role'),
          fill: '16ch',
          render: (r) => (
            <span className="members-line">
              {nameCell(r)}
              <span className="members-narrow members-narrow--whole">
                {r.isFixed && <LockGlyph role="img" aria-label={t('members.roles.kind.fixed')} aria-hidden={undefined} />}
                {r.memberCount > 0 && t(r.memberCount === 1 ? 'members.roles.personOne' : 'members.roles.personMany', { count: r.memberCount })}
              </span>
            </span>
          ),
        },
      ]
    : [
        { key: 'role', header: t('members.column.role'), render: nameCell },
        ...(room ? [{ key: 'kind', header: t('members.roles.column.kind'), render: fixedMark } satisfies DataTableColumn<RoleDto>] : []),
        { key: 'people', header: t('members.tab.members'), numeric: true, render: (r) => (r.memberCount > 0 ? r.memberCount : '') },
        { key: 'approves', header: t('members.roles.column.approves'), fill: '12ch', render: (r) => <span title={approves(r)}>{approves(r)}</span> },
        ...(room
          ? [
              {
                key: 'changed',
                header: t('members.roles.column.changed'),
                render: (r) => (
                  <span className="members-dim members-since" title={changed(r)}>
                    {wide || r.changedAt === undefined ? changed(r) : swissDay(bookDayOf(r.changedAt))}
                  </span>
                ),
              } satisfies DataTableColumn<RoleDto>,
            ]
          : []),
      ];

  const originName = (role: RoleDto): string | null => {
    if (role.origin === undefined) return null;
    if (role.origin.kind === 'template') return tStrict(`members.roles.template.${role.origin.id}`);
    const source = roles.find((r) => r.id === role.origin?.id);
    return source === undefined ? null : nameOf(source);
  };

  return (
    <div className="members-list" ref={(el) => {
        measureWide(el);
        measureRoom(el);
      }} data-room={room ? undefined : 'little'}>
      <span className="members-phone-head">
        <HeaderFilterButton view={head.view} />
      </span>
      <DataTable
        columns={chosen.of(columns)}
        rows={rows}
        rowKey={(role) => role.id}
        headerFilter={head.view}
        tableId="members.roles"
        caption={t('members.roles.aria')}
        expand={{
          openKey: openRole,
          onOpenChange: props.onOpenRole,
          label: (role) => t('members.roles.open', { role: nameOf(role) }),
          render: (role) => (
            <RoleDetail
              key={role.id}
              role={role}
              name={nameOf(role)}
              table={table}
              originName={originName(role)}
              members={members}
              catalogue={catalogue}
              busy={busy}
              saveButton={props.saveButton}
              fresh={freshRole === role.id}
              pairLabel={props.pairLabel}
              onAct={(act) => props.onAct(role, act)}
              onSave={(change) => props.onSave(role, change)}
              onPeople={() => props.onPeople(role.id)}
              onCopy={() => props.onCopy(role.id)}
              onViewAs={props.onViewAs === undefined ? undefined : () => props.onViewAs?.(role.id)}
              onArchive={() => props.onArchive(role)}
            />
          ),
        }}
        emptyState={
          <EmptyState
            title={t('members.roles.none')}
            hint=""
            action={{ label: t('members.clearSearch'), onClick: props.onClearSearch }}
          />
        }
      />
    </div>
  );
}
