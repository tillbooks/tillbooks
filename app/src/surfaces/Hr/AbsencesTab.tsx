/**
 * E02 Abwesenheiten tab. D240 rows: sp-abs-studio (record and cancel), sp-abs-kinds (accident,
 * military_civil_service, maternity, paternity, child_care, adoption, relative_care, training, compensation besides vacation, sick, other), sp-abs-halfday (a half day,
 * from = to), sp-abs-open-end (a long sickness with no end date yet).
 *
 * The list is SELF-SCOPED by the engine: without `hr.manage` it answers the reader's own rows only, and
 * this surface shows what it answers (a colleague's absence existing is itself the sensitive fact).
 * Recording and cancelling need `hr.manage`; the add row and the row overflow show only then.
 *
 * Layout A (the owner's pick of 25.11.2026): the search by person, then Person, Art, Von, Bis. The add row opens from
 * the page head's `+ Abwesenheit` (`command`) or the empty list's action. In the person layout C (`employeeId`) the
 * list is one person's, without the person column, and the add row records for that person.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate } from '../../i18n';
import { DataTable } from '../../components/DataTable';
import { useJustAdded, useTableList, type TableColumn } from '../../components/TableList';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { Status } from '../../components/Status';
import { FilterBar } from '../../components/FilterBar';
import { IconButton } from '../../components/IconButton';
import { EmptyState, ErrorBanner, PermissionDenied, refusalText } from '../../components/states';
import { PhoneHeads } from './listParts';
import { ABSENCE_KINDS, newKey, parseAbsence, parseEmployee, rowsOf, type Absence, type Employee, type HrCommand } from './model';

const FULL_DAY = 'full';
const absenceKey = (a: Absence): string => a.id;

export interface AbsencesTabProps {
  /** One person's absences (the person layout C). */
  employeeId?: string;
  /** The page head's `+ Abwesenheit`: opens the add row. */
  command?: HrCommand | null;
  /** The press was acted on: the page clears it. */
  onCommandDone?: () => void;
  /** A write moved the list: the page re-reads its counts. */
  onChanged?: () => void;
}

export function AbsencesTab({ employeeId: fixedEmployee, command = null, onCommandDone, onChanged }: AbsencesTabProps = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canManage = useCan('hr.manage');

  const [absences, setAbsences] = useState<Absence[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [search, setSearch] = useState('');
  // The absence just recorded is seen, whatever the heads filter (`useJustAdded`).
  const added = useRef<(key: string | null | undefined) => void>(() => {});
  const [adding, setAdding] = useState(false);
  const startAdd = useCallback(() => {
    setAdding(true);
    window.setTimeout(() => document.getElementById('hr-absence-person')?.focus(), 0);
  }, []);
  useEffect(() => {
    if (command === null) return;
    onCommandDone?.();
    if (command.kind === 'add') startAdd();
  }, [command, onCommandDone, startAdd]);
  const [form, setForm] = useState<{ employeeId: string; kind: string; from: string | null; to: string | null; half: string }>({
    employeeId: fixedEmployee ?? '',
    kind: 'vacation',
    from: null,
    to: null,
    half: FULL_DAY,
  });

  // `quiet`: a re-read after the person's own write keeps the table (and an open row) on screen.
  const load = useCallback(async (quiet = false) => {
    if (workspaceId === null) return;
    if (!quiet) setLoading(true);
    setFailed(false);
    setDenied(false);
    const [res, emp] = await Promise.all([client.call('hr_absence_list', { workspaceId }), client.call('hr_employee_list', { workspaceId })]);
    setLoading(false);
    if (isErr(res.body)) {
      if (res.body.error === 'permission_denied' || res.status === 403) setDenied(true);
      else setFailed(true);
      return;
    }
    const rows = rowsOf(res.body, 'absences');
    if (rows === null) {
      setFailed(true);
      return;
    }
    setAbsences(rows.map(parseAbsence));
    if (!isErr(emp.body)) setEmployees((rowsOf(emp.body, 'employees') ?? []).map(parseEmployee));
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const names = useMemo(() => new Map(employees.map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()])), [employees]);

  // A half day is one day: offered while no other end date is set (sp-abs-halfday).
  const oneDay = form.to === null || form.to === form.from;
  const ready = form.employeeId !== '' && form.from !== null && (form.to === null || form.to >= form.from);

  const record = async () => {
    if (workspaceId === null || !ready || form.from === null) return;
    setWriteError(null);
    const half = oneDay && form.half !== FULL_DAY ? form.half : null;
    const res = await client.call('hr_absence_record', {
      workspaceId,
      employeeId: form.employeeId,
      kind: form.kind,
      fromDate: form.from,
      // A half day is that one day; no end date otherwise is an open end (sp-abs-open-end).
      ...(half !== null ? { halfDay: half, toDate: form.from } : form.to !== null ? { toDate: form.to } : {}),
      idempotencyKey: newKey(),
    });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    setForm({ ...form, from: null, to: null, half: FULL_DAY });
    setSearch('');
    added.current(String((res.body as Record<string, unknown>).absenceId ?? ''));
    await load(true);
    onChanged?.();
  };

  const cancel = async (a: Absence) => {
    if (workspaceId === null) return;
    setWriteError(null);
    const res = await client.call('hr_absence_cancel', { workspaceId, absenceId: a.id, idempotencyKey: newKey() });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    await load(true);
    onChanged?.();
  };

  // The person's own list (layout C) holds that person's rows only.
  const rows = useMemo(() => (fixedEmployee === undefined ? absences : absences.filter((a) => a.employeeId === fixedEmployee)), [absences, fixedEmployee]);
  const columns = useMemo<TableColumn<Absence>[]>(() => {
    const until = (a: Absence): string => {
      if (a.halfDay !== null) return t(`hr.absence.half.${a.halfDay}`);
      if (a.openEnd || a.toDate === null) return t('hr.absence.open');
      return formatDate(a.toDate);
    };
    const period = (a: Absence): string => {
      if (a.halfDay !== null) return `${formatDate(a.fromDate)}, ${t(`hr.absence.half.${a.halfDay}`)}`;
      if (a.openEnd || a.toDate === null) return t('hr.absence.openEnd', { from: formatDate(a.fromDate) });
      return a.toDate === a.fromDate ? formatDate(a.fromDate) : `${formatDate(a.fromDate)} – ${formatDate(a.toDate)}`;
    };
    // The one text column is the person (or, in one person's list, the kind). At phone width a row reads as two
    // lines (Hr.css `hr-ph`): who and the dates, then the kind and the state.
    return [
      ...(fixedEmployee === undefined
        ? [{ key: 'person', header: t('spesen.col.person'), name: true, fill: true, value: (a: Absence) => names.get(a.employeeId) ?? '', render: (a: Absence) => <span data-ph="a" title={names.get(a.employeeId) ?? ''}>{names.get(a.employeeId) ?? ''}</span> }]
        : []),
      // A kind of absence is a category, not a state: the word alone, no text glyph.
      {
        key: 'kind',
        header: t('hr.absence.col.kind'),
        kind: 'category',
        ...(fixedEmployee !== undefined ? { name: true, fill: true } : {}),
        value: (a) => t(`hr.absence.kind.${a.kind}`),
        render: (a) => <span data-ph={fixedEmployee === undefined ? 'c' : 'a'}>{t(`hr.absence.kind.${a.kind}`)}</span>,
      },
      {
        key: 'from',
        header: t('hr.absence.from'),
        kind: 'date',
        value: (a) => a.fromDate,
        render: (a) => (
          <span className="t-num" title={period(a)} data-ph="b">
            {formatDate(a.fromDate)}
            <span className="hr-ph-only"> – {until(a)}</span>
          </span>
        ),
      },
      {
        key: 'to',
        header: t('hr.absence.to'),
        kind: 'date',
        // A half day ends the day it starts; an open end has no day.
        value: (a) => (a.halfDay !== null ? a.fromDate : a.openEnd ? null : a.toDate),
        blankLabel: t('hr.absence.open'),
        render: (a) => <span className="t-num">{until(a)}</span>,
      },
      {
        key: 'status',
        header: t('hr.claim.status'),
        kind: 'status',
        value: (a) => (a.status === 'cancelled' ? t('hr.absence.cancelled') : null),
        blankLabel: t('hr.absence.recorded'),
        render: (a) => (a.status === 'cancelled' ? <span data-ph="d"><Status kind="inactive" label={t('hr.absence.cancelled')} /></span> : ''),
      },
    ];
  }, [t, names, fixedEmployee]);
  const keep = useCallback((a: Absence) => (names.get(a.employeeId) ?? '').toLowerCase().includes(search.trim().toLowerCase()), [names, search]);
  const list = useTableList<Absence>({
    id: 'hr-absences',
    // Filters that name a person are one company's own.
    headId: `hr-absences.${workspaceId ?? ''}`,
    name: t('hr.tab.absences'),
    columns,
    rows,
    rowKey: absenceKey,
    loads: 'all',
    ...(search.trim() === '' ? {} : { keep }),
    // One person's list is another one each time: its filter and sort end with it.
    ...(fixedEmployee === undefined ? {} : { remember: false }),
    defaultSort: { key: 'from', dir: 'desc' },
  });
  added.current = useJustAdded(list);

  const emptyState =
    search.trim() !== '' ? (
      <EmptyState title={t('hr.empty.absences')} filtered={{ onClear: () => setSearch(''), clearLabel: t('spesen.filter.clear') }} />
    ) : (
      <EmptyState title={t('hr.empty.absences')} {...(canManage ? { action: { label: t('hr.absence.add'), onClick: startAdd } } : {})} />
    );

  if (denied) return <PermissionDenied title={t('hr.denied.title')} body={t('hr.denied.body')} />;
  if (failed) return <ErrorBanner context="read" message={t('hr.error.load')} onRetry={() => void load()} />;

  return (
    <div className="hr-panel hr-ph">
      {fixedEmployee === undefined && (
        <FilterBar
          searchValue={search}
          onSearchChange={setSearch}
          searchLabel={t('hr.absence.search')}
          searchPlaceholder={t('hr.absence.search')}
          onClear={() => setSearch('')}
          clearLabel={t('spesen.filter.clear')}
          active={search.trim() !== ''}
        >
          <PhoneHeads view={list.view} />
        </FilterBar>
      )}
      {fixedEmployee !== undefined && <PhoneHeads view={list.view} />}
      {canManage && adding && (
        <form
          className="form-line hr-form"
          aria-label={t('hr.absence.add')}
          onSubmit={(e) => {
            e.preventDefault();
            void record();
          }}
        >
          {fixedEmployee === undefined && (
          <Select
            id="hr-absence-person"
            value={form.employeeId}
            onChange={(v) => setForm({ ...form, employeeId: v })}
            placeholder={t('spesen.col.person')}
            options={employees.filter((e) => !e.archived).map((e) => ({ value: e.id, label: `${e.firstName} ${e.lastName}`.trim() }))}
            ariaLabel={t('spesen.col.person')}
          />
          )}
          <Select
            id={fixedEmployee !== undefined ? 'hr-absence-person' : undefined}
            value={form.kind}
            onChange={(v) => setForm({ ...form, kind: v })}
            options={ABSENCE_KINDS.map((k) => ({ value: k, label: t(`hr.absence.kind.${k}`) }))}
            ariaLabel={t('hr.absence.col.kind')}
          />
          <DateField value={form.from} onChange={(v) => setForm({ ...form, from: v })} ariaLabel={t('hr.absence.from')} />
          <DateField value={form.to} onChange={(v) => setForm({ ...form, to: v })} ariaLabel={t('hr.absence.to')} min={form.from} />
          {oneDay && (
            <Select
              value={form.half}
              onChange={(v) => setForm({ ...form, half: v })}
              options={[
                { value: FULL_DAY, label: t('hr.absence.half.full') },
                { value: 'am', label: t('hr.absence.half.am') },
                { value: 'pm', label: t('hr.absence.half.pm') },
              ]}
              ariaLabel={t('hr.absence.half.label')}
            />
          )}
          <button type="submit" className="btn btn--secondary" disabled={!ready}>
            {t('hr.absence.add')}
          </button>
          <IconButton icon="close" small name={t('spesen.reverseDialog.cancel')} context={t('hr.absence.add')} onClick={() => setAdding(false)} />
        </form>
      )}
      {writeError !== null && <ErrorBanner error={writeError} message={refusalText(t, writeError, { own: 'hr.error' })} />}
      <DataTable
        list={list}
        loading={loading}
        caption={t('hr.tab.absences')}
        rowClassName={(a) => (a.status === 'cancelled' ? 'hr-cancelled' : undefined)}
        {...(canManage
          ? {
              rowActions: (a: Absence) =>
                a.status === 'cancelled' ? [] : [{ key: 'cancel', label: t('hr.absence.cancel'), danger: true, onSelect: () => void cancel(a) }],
              rowActionsLabel: (a: Absence) => t('hr.absence.actions', { name: names.get(a.employeeId) ?? '', date: formatDate(a.fromDate) }),
            }
          : {})}
        emptyState={emptyState}
        noMatch={list.view.activeCount === 0 ? emptyState : undefined}
      />
    </div>
  );
}
