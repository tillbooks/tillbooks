/**
 * E02 Mitarbeitende tab. D240 rows: sp-emp-edit, sp-emp-archive, sp-emp-columns, sp-emp-contact,
 * sp-emp-login, sp-rep-approver, sp-emp-ahv-check, sp-pay-balance (the "steht noch zu" column).
 *
 * Layout A (the owner's pick of 25.11.2026): Name, Pensum, Eintritt, Genehmigt durch, Steht noch zu, and a warning
 * glyph when the person has no contact (a claim can then never be approved). The AHV number and the Austritt live
 * in the open row. The page head's `+ Person` (`command`) opens the short add row above the table (D187, Hinzufügen
 * A); the empty roster offers the same. In the person layout C, `only` shows one person's record, always open.
 *
 * A row opens IN PLACE to its editor
 * (names, grade, Eintritt, Austritt, the contact that a reimbursement pays, the login whose calls
 * self-scope to this person, the person who approves their claims). The contact is picked from the
 * vendor contacts or created from the person's name (`createContact: true`); without one a claim can
 * never be approved (`needs_employee_contact`). Archiving is reversible and sits in the row overflow.
 *
 * The AHV number is masked unless the reader holds `hr.sensitive`; writing it needs that right too, so
 * the field shows only then. A mistyped number is the engine's `invalid_ahv` (EAN-13 check digit).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate } from '../../i18n';
import { DataTable } from '../../components/DataTable';
import { moreOf, SetFacets, useJustAdded, useTableList, type TableColumn } from '../../components/TableList';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { Combobox, type ComboboxOption } from '../../components/AccountCombobox';
import { IconButton } from '../../components/IconButton';
import { Status } from '../../components/Status';
import { WarnTriangleGlyph } from '../../components/icons';
import { displayName } from '../../lib/displayName';
import { EmptyState, ErrorBanner, PermissionDenied, refusalText } from '../../components/states';
import { KeptMark, KeptScope } from '../../components/KeptMark';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { Money, PhoneHeads } from './listParts';
import { newKey, parseEmployee, parseMembers, rowsOf, type Employee, type HrCommand, type Member } from './model';

const NO_PERSON = { firstName: '', lastName: '', employmentPct: '100', startsOn: '' };

/** The contact choice that creates a new vendor contact named after the person. */
const CREATE_CONTACT = '__create__';

const employeeKey = (e: Employee): string => e.id;

export interface EmployeesTabProps {
  /** The page head's `+ Person`: opens the add row and puts the cursor in its first field. */
  command?: HrCommand | null;
  /** The press was acted on: the page clears it. */
  onCommandDone?: () => void;
  /** A write moved the roster: the page re-reads its counts. */
  onChanged?: () => void;
  /** The person layout C's Stammdaten: this one person's record, open, and nothing else. */
  only?: string;
}

export function EmployeesTab({ command = null, onCommandDone, onChanged, only }: EmployeesTabProps = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canManage = useCan('hr.manage');
  const canSensitive = useCan('hr.sensitive');

  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [search, setSearch] = useState('');
  const [archived, setArchived] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [contacts, setContacts] = useState<ComboboxOption[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [balance, setBalance] = useState<{ currency: string; owed: Map<string, number> } | null>(null);
  // The balance read failed (not refused): the list says so and offers to read it again, never a row of dashes.
  const [balanceFailed, setBalanceFailed] = useState(false);
  // The person just added is seen, whatever the heads filter (`useJustAdded`).
  const added = useRef<(key: string | null | undefined) => void>(() => {});
  // Personal data: the entry goes no further than this window.
  const kept = useKeptForm(workspaceId, 'hr.employee.new', { sensitive: true, onAct: () => setWriteError(null) });
  const [addEmp, setAddEmp] = useKept(kept, 'person', NO_PERSON);
  const [addContact, setAddContact] = useKept(kept, 'contact', '');
  const firstNameRef = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const startAdd = useCallback(() => {
    setAdding(true);
    // The row mounts with this render; the cursor goes to its first field on the next frame.
    window.setTimeout(() => firstNameRef.current?.focus(), 0);
  }, []);
  useEffect(() => {
    if (command === null) return;
    onCommandDone?.();
    if (command.kind === 'add') startAdd();
  }, [command, onCommandDone, startAdd]);

  // `quiet`: a re-read after the person's own write keeps the table (and an open row) on screen.
  const load = useCallback(async (quiet = false) => {
    if (workspaceId === null) return;
    if (!quiet) setLoading(true);
    setFailed(false);
    setDenied(false);
    const [res, bal] = await Promise.all([
      client.call('hr_employee_list', { workspaceId, ...(archived !== null ? { includeArchived: true } : {}) }),
      client.call('hr_employee_balance', { workspaceId }),
    ]);
    setLoading(false);
    if (isErr(res.body)) {
      if (res.body.error === 'permission_denied' || res.status === 403) setDenied(true);
      else setFailed(true);
      return;
    }
    const rows = rowsOf(res.body, 'employees');
    if (rows === null) {
      setFailed(true);
      return;
    }
    setEmployees(rows.map(parseEmployee));
    // sp-pay-balance: what each person is still owed on 2260, in the currency the read names.
    if (!isErr(bal.body)) {
      const b = bal.body as { currency?: unknown };
      const owed = new Map((rowsOf(bal.body, 'balances') ?? []).map((r) => [String(r.employeeId), typeof r.owedBaseMinor === 'number' ? r.owedBaseMinor : 0]));
      setBalance(typeof b.currency === 'string' ? { currency: b.currency, owed } : null);
    } else setBalance(null);
    setBalanceFailed(isErr(bal.body) && bal.body.error !== 'permission_denied' && bal.status !== 403);
  }, [client, workspaceId, archived]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (workspaceId === null || !canManage) return;
    let live = true;
    void (async () => {
      const [con, mem] = await Promise.all([client.call('list_contacts', { workspaceId }), client.call('list_members', { workspaceId })]);
      if (!live) return;
      if (!isErr(con.body)) {
        setContacts(
          (rowsOf(con.body, 'contacts') ?? [])
            .filter((c) => c.partyRole === 'vendor' || c.partyRole === 'both')
            .map((c) => ({ id: String(c.id), label: String(c.name ?? c.id) })),
        );
      }
      if (!isErr(mem.body)) setMembers(parseMembers(mem.body));
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, canManage]);

  const memberName = useMemo(() => new Map(members.map((m) => [m.actorId, m.name])), [members]);
  const contactOptions = useMemo<ComboboxOption[]>(() => [{ id: CREATE_CONTACT, label: t('hr.employee.contactCreate') }, ...contacts], [contacts, t]);

  const write = useCallback(
    async (verb: string, input: Record<string, unknown>): Promise<boolean> => {
      if (workspaceId === null) return false;
      setWriteError(null);
      const res = await client.call(verb, { workspaceId, idempotencyKey: newKey(), ...input });
      if (isErr(res.body)) {
        setWriteError(res.body);
        return false;
      }
      if (verb === 'hr_employee_upsert' && (input.employee as { id?: string }).id === undefined) {
        setSearch('');
        added.current(String((res.body as { employeeId?: unknown }).employeeId ?? ''));
      }
      await load(true);
      onChanged?.();
      return true;
    },
    [client, workspaceId, load, onChanged],
  );

  const createEmployee = async () => {
    await write('hr_employee_upsert', {
      idempotencyKey: kept.key(),
      employee: {
        firstName: addEmp.firstName,
        lastName: addEmp.lastName,
        employmentPct: Number(addEmp.employmentPct),
        startsOn: addEmp.startsOn,
        ...(addContact === CREATE_CONTACT ? { createContact: true } : addContact !== '' ? { contactId: addContact } : {}),
      },
    });
  };

  const owedOf = useCallback((e: Employee): number | null => e.owedBaseMinor ?? balance?.owed.get(e.id) ?? null, [balance]);
  const approverOf = useCallback(
    (e: Employee): string => (e.approverActor === null ? '' : (memberName.get(e.approverActor) ?? displayName(e.approverActor, [], t).label)),
    [memberName, t],
  );
  const columns = useMemo<TableColumn<Employee>[]>(
    () => [
      {
        key: 'name',
        header: t('hr.employee.name'),
        name: true,
        fill: true,
        value: (e) => `${e.firstName} ${e.lastName}`.trim(),
        render: (e) => (
          <span className="hr-title" data-ph="a" title={`${e.firstName} ${e.lastName}`.trim()}>
            <span className="hr-ellip">{`${e.firstName} ${e.lastName}`.trim()}</span>
            {e.archived && <Status kind="inactive" label={t('hr.employee.archived')} />}
          </span>
        ),
      },
      { key: 'pct', header: t('hr.employee.pct'), kind: 'number', value: (e) => e.employmentPct, render: (e) => <span data-ph="c">{`${e.employmentPct} %`}</span> },
      { key: 'startsOn', header: t('hr.employee.startsOn'), kind: 'date', value: (e) => e.startsOn, render: (e) => <span className="t-num">{e.startsOn === '' ? '' : formatDate(e.startsOn)}</span> },
      { key: 'approver', header: t('hr.employee.approver'), kind: 'category', value: approverOf },
      // What the person is still to be paid: never hidden.
      {
        key: 'owed',
        header: t('hr.employee.owed'),
        kind: 'amount',
        always: true,
        value: (e) => {
          const owed = owedOf(e);
          return owed === null || balance === null ? null : { minor: owed, currency: balance.currency };
        },
        ...(balanceFailed ? { readAgain: () => void load(true) } : {}),
        render: (e) => {
          const owed = owedOf(e);
          return owed === null || owed === 0 || balance === null ? (
            <span className="hr-mute" data-ph="b">–</span>
          ) : (
            <span data-ph="b"><Money minor={owed} currency={balance.currency} /></span>
          );
        },
      },
      {
        key: 'contact',
        header: t('hr.employee.contact'),
        kind: 'status',
        value: (e) => (e.contactId === null ? t('hr.employee.contactMissing') : null),
        render: (e) =>
          e.contactId === null ? (
            <span className="hr-glyph hr-glyph--warn" data-ph="d" role="img" aria-label={t('hr.employee.contactMissing')} title={t('hr.employee.contactMissing')}>
              <WarnTriangleGlyph size={16} />
            </span>
          ) : (
            ''
          ),
      },
    ],
    [t, approverOf, owedOf, balance, balanceFailed, load],
  );
  const rows = useMemo(() => employees.filter((e) => (archived === null ? !e.archived : true)), [employees, archived]);
  const keep = useCallback((e: Employee) => `${e.firstName} ${e.lastName}`.toLowerCase().includes(search.trim().toLowerCase()), [search]);
  const list = useTableList<Employee>({
    id: 'hr-employees',
    // Filters that name a person or what they are owed are one company's own.
    headId: `hr-employees.${workspaceId ?? ''}`,
    name: t('hr.tab.employees'),
    columns,
    rows,
    rowKey: employeeKey,
    loads: 'all',
    ...(search.trim() === '' ? {} : { keep }),
    // The person layout shows one record and no list.
    configurable: only === undefined,
  });
  added.current = useJustAdded(list);

  // No column covers the archived ones: the choice stands behind «Weitere Filter» at the heads.
  const facets: FilterFacet[] = [
    { key: 'archived', label: t('hr.employee.archivedFacet'), options: [{ value: 'yes', label: t('hr.employee.archivedShow') }], value: archived, onChange: setArchived },
  ];
  const more = list.view.enabled ? moreOf(facets) : [];

  if (denied) return <PermissionDenied title={t('hr.denied.title')} body={t('hr.denied.body')} />;
  if (failed) return <ErrorBanner context="read" message={t('hr.error.load')} onRetry={() => void load()} />;

  if (only !== undefined) {
    const person = employees.find((e) => e.id === only);
    if (person === undefined) return null;
    return (
      <div className="hr-panel">
        {writeError !== null && <ErrorBanner error={writeError} message={refusalText(t, writeError, { own: 'hr.error' })} />}
        {canManage ? (
          <EmployeeEditor
            key={person.id}
            employee={person}
            contactOptions={contactOptions}
            members={members}
            canSensitive={canSensitive}
            onSave={async (patch) => {
              await write('hr_employee_upsert', { employee: { id: person.id, ...patch } });
            }}
          />
        ) : (
          <EmployeeFacts employee={person} />
        )}
      </div>
    );
  }

  const emptyState =
    search.trim() !== '' || archived !== null ? (
      <EmptyState title={t('hr.empty.employees')} filtered={{ onClear: () => { setSearch(''); setArchived(null); }, clearLabel: t('spesen.filter.clear') }} />
    ) : (
      // K-33: the empty roster offers the first step, the add row's first field.
      <EmptyState title={t('hr.empty.employees')} {...(canManage ? { action: { label: t('hr.action.add'), onClick: startAdd } } : {})} />
    );

  return (
    <div className="hr-panel hr-ph">
      {/* D187 (Hinzufügen A): a short add is one row above the table, fields side by side, opened by the head's +. */}
      {canManage && adding && (
        <form
          {...kept.mark}
          className="form-line hr-form"
          onSubmit={(e) => {
            e.preventDefault();
            void createEmployee();
          }}
        >
          <input ref={firstNameRef} className="field hr-form-name" aria-label={t('hr.employee.firstName')} placeholder={t('hr.employee.firstName')} value={addEmp.firstName} onChange={(e) => setAddEmp({ ...addEmp, firstName: e.target.value })} />
          <input className="field hr-form-name" aria-label={t('hr.employee.lastName')} placeholder={t('hr.employee.lastName')} value={addEmp.lastName} onChange={(e) => setAddEmp({ ...addEmp, lastName: e.target.value })} />
          <input className="field hr-form-pct" aria-label={t('hr.employee.pct')} type="number" min={1} max={100} step={0.01} value={addEmp.employmentPct} onChange={(e) => setAddEmp({ ...addEmp, employmentPct: e.target.value })} />
          <DateField value={addEmp.startsOn === '' ? null : addEmp.startsOn} onChange={(v) => setAddEmp({ ...addEmp, startsOn: v ?? '' })} ariaLabel={t('hr.employee.startsOn')} className="hr-form-date" />
          <span className="hr-form-contact">
            <KeptScope form={kept}><Combobox id="hr-add-contact" ariaLabel={t('hr.employee.contact')} options={contactOptions} value={addContact} onChange={setAddContact} placeholder={t('hr.employee.contact')} noMatchLabel={t('hr.employee.contactNone')} /></KeptScope>
          </span>
          <button type="submit" className="btn btn--secondary">{t('hr.action.add')}</button>
          <span className="kept-end">
            <KeptMark form={kept} />
            <IconButton icon="close" small name={t('spesen.reverseDialog.cancel')} context={t('hr.action.add')} onClick={() => setAdding(false)} />
          </span>
        </form>
      )}
      {writeError !== null && <ErrorBanner error={writeError} message={refusalText(t, writeError, { own: 'hr.error' })} />}
      <FilterBar searchValue={search} onSearchChange={setSearch} searchLabel={t('hr.employee.search')} searchPlaceholder={t('hr.employee.search')} facets={list.view.enabled ? [] : facets} onClear={() => { setSearch(''); setArchived(null); }} clearLabel={t('spesen.filter.clear')} active={search.trim() !== '' || archived !== null}>
        {list.view.enabled && <SetFacets facets={facets} />}
        <PhoneHeads view={list.view} more={more} />
      </FilterBar>
      <DataTable
        list={list}
        loading={loading}
        caption={t('hr.tab.employees')}
        rowClassName={(e) => (e.archived ? 'hr-cancelled' : undefined)}
        moreFilters={more}
        {...(canManage
          ? {
              expand: {
                render: (e: Employee) => (
                  <EmployeeEditor
                    employee={e}
                    contactOptions={contactOptions}
                    members={members}
                    canSensitive={canSensitive}
                    onSave={async (patch) => {
                      const ok = await write('hr_employee_upsert', { employee: { id: e.id, ...patch } });
                      if (ok) setOpenId(null);
                    }}
                    onCancel={() => setOpenId(null)}
                  />
                ),
                label: (e: Employee) => t('hr.employee.open', { name: `${e.firstName} ${e.lastName}` }),
                openKey: openId,
                onOpenChange: setOpenId,
              },
              rowActions: (e: Employee) => [
                e.archived
                  ? { key: 'restore', label: t('hr.employee.restore'), onSelect: () => void write('hr_employee_archive', { employeeId: e.id, archived: false }) }
                  : { key: 'archive', label: t('hr.employee.archive'), danger: true, onSelect: () => void write('hr_employee_archive', { employeeId: e.id, archived: true }) },
              ],
              rowActionsLabel: (e: Employee) => t('hr.employee.actions', { name: `${e.firstName} ${e.lastName}` }),
            }
          : {})}
        emptyState={emptyState}
        noMatch={list.view.activeCount === 0 ? emptyState : undefined}
      />
    </div>
  );
}

interface EmployeeEditorProps {
  employee: Employee;
  contactOptions: readonly ComboboxOption[];
  members: readonly Member[];
  canSensitive: boolean;
  onSave: (patch: Record<string, unknown>) => Promise<void>;
  /** Absent in the person layout, where the record stays open. */
  onCancel?: () => void;
}

/** sp-emp-edit: the open row's editor. Only changed fields are sent. */
function EmployeeEditor({ employee, contactOptions, members, canSensitive, onSave, onCancel }: EmployeeEditorProps) {
  const t = useT();
  const [firstName, setFirstName] = useState(employee.firstName);
  const [lastName, setLastName] = useState(employee.lastName);
  const [pct, setPct] = useState(String(employee.employmentPct));
  const [startsOn, setStartsOn] = useState<string | null>(employee.startsOn === '' ? null : employee.startsOn);
  const [endsOn, setEndsOn] = useState<string | null>(employee.endsOn);
  const [contact, setContact] = useState(employee.contactId ?? '');
  const [login, setLogin] = useState(employee.actorRef ?? '');
  const [approver, setApprover] = useState(employee.approverActor ?? '');
  const [ahv, setAhv] = useState('');

  const memberOptions = members.map((m) => ({ value: m.actorId, label: m.name }));
  const save = () => {
    const patch: Record<string, unknown> = { firstName, lastName };
    if (Number(pct) !== employee.employmentPct) patch.employmentPct = Number(pct);
    if (startsOn !== null) patch.startsOn = startsOn;
    if (endsOn !== employee.endsOn) patch.endsOn = endsOn;
    if (contact === CREATE_CONTACT) patch.createContact = true;
    else if (contact !== (employee.contactId ?? '')) patch.contactId = contact === '' ? null : contact;
    if (login !== (employee.actorRef ?? '')) patch.actorRef = login === '' ? null : login;
    if (approver !== (employee.approverActor ?? '')) patch.approverActor = approver === '' ? null : approver;
    if (canSensitive && ahv.trim() !== '') patch.ahvNr = ahv.trim();
    void onSave(patch);
  };

  return (
    <form
      className="hr-line-editor"
      aria-label={t('hr.employee.edit')}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="form-line">
        <Field label={t('hr.employee.firstName')} size="name">
          <input className="field" value={firstName} onChange={(e) => setFirstName(e.target.value)} />
        </Field>
        <Field label={t('hr.employee.lastName')} size="name">
          <input className="field" value={lastName} onChange={(e) => setLastName(e.target.value)} />
        </Field>
        <Field label={t('hr.employee.pct')} size="short">
          <input className="field" type="number" min={1} max={100} step={0.01} value={pct} onChange={(e) => setPct(e.target.value)} />
        </Field>
        <Field label={t('hr.employee.startsOn')} size="date">
          <DateField value={startsOn} onChange={setStartsOn} ariaLabel={t('hr.employee.startsOn')} />
        </Field>
        <Field label={t('hr.employee.endsOn')} size="date">
          <DateField value={endsOn} onChange={setEndsOn} ariaLabel={t('hr.employee.endsOn')} min={startsOn} />
        </Field>
      </div>
      <div className="form-line">
        <Field label={t('hr.employee.contact')}>
          <Combobox id={`hr-contact-${employee.id}`} ariaLabel={t('hr.employee.contact')} options={contactOptions} value={contact} onChange={setContact} placeholder={t('hr.employee.contact')} noMatchLabel={t('hr.employee.contactNone')} />
        </Field>
        <Field label={t('hr.employee.login')}>
          <Select value={login} onChange={setLogin} options={[{ value: '', label: t('hr.employee.loginNone') }, ...memberOptions]} ariaLabel={t('hr.employee.login')} />
        </Field>
        <Field label={t('hr.employee.approver')}>
          <Select value={approver} onChange={setApprover} options={[{ value: '', label: t('hr.employee.approverAny') }, ...memberOptions]} ariaLabel={t('hr.employee.approver')} />
        </Field>
        {canSensitive ? (
          <Field label={t('hr.employee.ahv')} size="code">
            <input className="field" inputMode="numeric" placeholder={employee.ahvNr ?? '756.0000.0000.00'} value={ahv} onChange={(e) => setAhv(e.target.value)} />
          </Field>
        ) : employee.ahvNr !== null || employee.ahvRestricted ? (
          <Field label={t('hr.employee.ahv')} size="code">
            <input className="field" readOnly value={employee.ahvRestricted ? t('hr.employee.ahv_restricted') : (employee.ahvNr ?? '')} />
          </Field>
        ) : null}
      </div>
      <div className="form-line hr-editor-actions">
        {onCancel !== undefined && (
          <button type="button" className="btn btn--secondary" onClick={onCancel}>
            {t('spesen.reverseDialog.cancel')}
          </button>
        )}
        <button type="submit" className="btn btn--secondary">
          {t('hr.employee.save')}
        </button>
      </div>
    </form>
  );
}

/** The person layout's Stammdaten for a reader without `hr.manage`: the facts, read-only. */
function EmployeeFacts({ employee }: { employee: Employee }) {
  const t = useT();
  const rows: [string, string][] = [
    [t('hr.employee.pct'), `${employee.employmentPct} %`],
    [t('hr.employee.startsOn'), employee.startsOn === '' ? '' : formatDate(employee.startsOn)],
    [t('hr.employee.endsOn'), employee.endsOn === null ? '' : formatDate(employee.endsOn)],
    [t('hr.employee.contact'), employee.contactName ?? (employee.contactId === null ? t('hr.employee.contactMissing') : '')],
    [t('hr.employee.ahv'), employee.ahvRestricted ? t('hr.employee.ahv_restricted') : (employee.ahvNr ?? '')],
  ];
  return (
    <dl className="hr-facts">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
