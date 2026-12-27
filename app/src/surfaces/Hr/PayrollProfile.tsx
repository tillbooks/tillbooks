/**
 * Q04 (D242), Lohnstammdaten: the persons with their payroll profile and holiday balance, under the Lohn tab.
 *
 * Layout A: one list of persons (name, Pensum, Ferienguthaben); a row opens its detail with the fields, the
 * version list and the save. Sensitive fields (birth date, sex, nationality, permit, civil status) show only
 * for a holder of `hr.sensitive`, else a lock icon says why. The engine is the gate (`payroll_profile_set`
 * refuses what this pre-hides); the shared `Select` for every choice, icons with their words on hover.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { formatCalendar } from '../../lib/format';
import { DateField } from '../../components/DateField';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { Field } from '../../components/Field';
import { EmptyState, ErrorBanner, refusalText } from '../../components/states';
import { Status } from '../../components/Status';
import { bookThisYear } from '../../lib/bookDay';

const newKey = () => crypto.randomUUID();
const personKey = (p: Person): string => p.id;

/** The engine's code lists (`src/core/payroll/profileFields.ts`). */
const PERMITS = ['B', 'C', 'F', 'G', 'L', 'N', 'S', 'Ci'] as const;
const CIVIL = ['ledig', 'verheiratet', 'eingetragen', 'geschieden', 'getrennt', 'verwitwet', 'dissolved'] as const;
const CANTONS = ['AG', 'AI', 'AR', 'BE', 'BL', 'BS', 'FR', 'GE', 'GL', 'GR', 'JU', 'LU', 'NE', 'NW', 'OW', 'SG', 'SH', 'SO', 'SZ', 'TG', 'TI', 'UR', 'VD', 'VS', 'ZG', 'ZH'] as const;
const SEXES = ['f', 'm'] as const;
const EXIT_REASONS = ['kuendigung_an', 'kuendigung_ag', 'vereinbarung', 'befristet', 'pensionierung', 'tod', 'andere'] as const;
const YES_NO = ['yes', 'no'] as const;
/** The off-by-default groups this card shows once their setting is on (the engine refuses them otherwise). */
const GROUP_SETTINGS = ['hr.exit_reason', 'payroll.source_tax', 'payroll.cross_border', 'payroll.absence_pay', 'hr.children', 'hr.cost_center_split'] as const;
/** Structured fields, edited as their parts (`sourceTax.canton`); booleans as yes or no. */
const NESTED = ['sourceTax', 'crossBorder'] as const;
const BOOLEAN_KEYS = new Set(['spouseSwissOrC', 'crossBorder.certificateOfResidence']);

interface Person {
  id: string;
  firstName: string;
  lastName: string;
  employmentPct: number;
}

interface Balance {
  employeeId: string;
  balanceDays: number;
  entitlementDays: number;
  takenDays: number;
}

interface AbsenceRow {
  absenceId: string;
  kind: string;
  fromDate: string;
  toDate: string;
  continuedPayPct: number | null;
  incapacityPct: number | null;
}

/** A list field edited as rows of text cells (children, the cost-centre split). */
type ListRow = Record<string, string>;

interface Version {
  versionId: string;
  validFrom: string;
}

type Form = Record<string, string>;

const TEXT_FIELDS = ['personnelNumber', 'residenceMunicipality', 'workplace'] as const;

function asPeople(body: unknown): Person[] {
  const list = (body as Record<string, unknown> | null)?.employees;
  return Array.isArray(list) ? (list as Person[]) : [];
}

function toForm(profile: Record<string, unknown> | null): Form {
  const out: Form = {};
  if (profile === null) return out;
  const put = (k: string, v: unknown) => {
    if (typeof v === 'string' || typeof v === 'number') out[k] = String(v);
    else if (typeof v === 'boolean') out[k] = v ? 'yes' : 'no';
  };
  for (const [k, v] of Object.entries(profile)) {
    if ((NESTED as readonly string[]).includes(k) && typeof v === 'object' && v !== null) {
      for (const [sub, sv] of Object.entries(v as Record<string, unknown>)) put(`${k}.${sub}`, sv);
    } else put(k, v);
  }
  return out;
}

/** The value a form cell sends: a number for the hours, a boolean for a yes or no, else the text. */
function cellValue(k: string, v: string): unknown {
  if (k === 'weeklyHours' || k === 'holidayWeeks' || k === 'holidayCarryoverDays') return Number(v);
  if (BOOLEAN_KEYS.has(k)) return v === 'yes';
  return v;
}

/** The patch of what changed: plain fields one by one, a structured field whole when any part moved. */
function patchOf(form: Form, saved: Form): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(form), ...Object.keys(saved)]);
  for (const k of keys) {
    if (k.includes('.')) continue;
    const v = form[k] ?? '';
    if ((saved[k] ?? '') === v) continue;
    patch[k] = v === '' ? null : cellValue(k, v);
  }
  for (const group of NESTED) {
    const parts = [...keys].filter((k) => k.startsWith(`${group}.`));
    if (!parts.some((k) => (form[k] ?? '') !== (saved[k] ?? ''))) continue;
    const filled = parts.filter((k) => (form[k] ?? '') !== '');
    patch[group] = filled.length === 0 ? null : Object.fromEntries(filled.map((k) => [k.slice(group.length + 1), cellValue(k, form[k] as string)]));
  }
  return patch;
}

export function PayrollProfile({ onAddPeople }: { onAddPeople?: () => void } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canManage = useCan('hr.manage');
  const canSensitive = useCan('hr.sensitive');

  const [people, setPeople] = useState<Person[]>([]);
  const [balances, setBalances] = useState<Record<string, Balance>>({});
  // The holiday read failed (not refused): the list says so and offers to read it again.
  const [balanceFailed, setBalanceFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<Err | null>(null);
  const [selected, setSelected] = useState<Person | null>(null);
  const [form, setForm] = useState<Form>({});
  const [saved, setSaved] = useState<Form>({});
  const [versions, setVersions] = useState<Version[]>([]);
  const [ahvCheck, setAhvCheck] = useState<string | null>(null);
  const [refAge, setRefAge] = useState<string | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [savedNote, setSavedNote] = useState(false);
  const [busy, setBusy] = useState(false);
  const [groupsOn, setGroupsOn] = useState<ReadonlySet<string>>(new Set());
  const [absences, setAbsences] = useState<AbsenceRow[]>([]);
  const [children, setChildren] = useState<ListRow[]>([]);
  const [split, setSplit] = useState<ListRow[]>([]);
  const [savedLists, setSavedLists] = useState<{ children: string; split: string }>({ children: '[]', split: '[]' });
  const [absEdit, setAbsEdit] = useState<Record<string, { pay: string; inc: string }>>({});
  const year = bookThisYear();

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void Promise.all(GROUP_SETTINGS.map((key) => client.call('settings_get', { workspaceId, key }))).then((answers) => {
      if (!live) return;
      const on = new Set<string>();
      answers.forEach((a, i) => {
        const setting = (a.body as unknown as { setting?: { value?: unknown } } | null)?.setting;
        if (!isErr(a.body) && setting?.value === 'on') on.add(GROUP_SETTINGS[i] as string);
      });
      setGroupsOn(on);
    });
    return () => { live = false; };
  }, [client, workspaceId]);

  const load = useCallback(async () => {
    if (workspaceId === null) { setLoading(false); return; }
    setLoading(true);
    setFailed(null);
    const res = await client.call('hr_employee_list', { workspaceId });
    if (isErr(res.body)) {
      setFailed(res.body);
      setLoading(false);
      return;
    }
    setPeople(asPeople(res.body));
    const bal = await client.call('holiday_balance', { workspaceId, year });
    if (!isErr(bal.body)) {
      const list = (bal.body as unknown as { balances?: Balance[] }).balances ?? [];
      setBalances(Object.fromEntries(list.map((b) => [b.employeeId, b])));
    }
    setBalanceFailed(isErr(bal.body) && bal.body.error !== 'permission_denied' && bal.status !== 403);
    setLoading(false);
  }, [client, workspaceId, year]);

  useEffect(() => { void load(); }, [load]);

  const columns = useMemo<TableColumn<Person>[]>(
    () => [
      { key: 'name', header: t('payrollProfile.col.name'), name: true, fill: true, value: (p) => `${p.firstName} ${p.lastName}` },
      { key: 'pct', header: t('payrollProfile.col.pct'), kind: 'number', value: (p) => p.employmentPct, render: (p) => `${p.employmentPct} %` },
      {
        key: 'holiday',
        header: t('payrollProfile.col.holiday', { year: String(year) }),
        kind: 'number',
        value: (p) => balances[p.id]?.balanceDays ?? null,
        ...(balanceFailed ? { readAgain: () => void load() } : {}),
      },
    ],
    [t, year, balances, balanceFailed, load],
  );
  const list = useTableList<Person>({
    id: 'hr-payroll-people',
    // Filters that name a person are one company's own.
    headId: `hr-payroll-people.${workspaceId ?? ''}`,
    name: t('payrollProfile.title'),
    columns,
    rows: people,
    rowKey: personKey,
    loads: 'all',
  });

  const open = useCallback(async (p: Person) => {
    if (workspaceId === null) return;
    setSelected(p);
    setError(null);
    setSavedNote(false);
    const res = await client.call('payroll_profile_get', { workspaceId, employeeId: p.id, history: true, includeSensitive: true });
    if (isErr(res.body)) { setError(res.body); return; }
    const body = res.body as unknown as { profile: Record<string, unknown> | null; history?: Version[]; ahvCheck?: string; absences?: AbsenceRow[] };
    const abs = body.absences ?? [];
    setAbsences(abs);
    setAbsEdit(Object.fromEntries(abs.map((a) => [a.absenceId, { pay: a.continuedPayPct === null ? '' : String(a.continuedPayPct), inc: a.incapacityPct === null ? '' : String(a.incapacityPct) }])));
    const f = toForm(body.profile);
    if (body.profile !== null && body.profile.weeklyHoursDerived === true) delete f.weeklyHours;
    setForm(f);
    const kids = Array.isArray(body.profile?.children) ? (body.profile?.children as Array<Record<string, unknown>>).map((c) => ({ firstName: String(c.firstName ?? ''), birthDate: String(c.birthDate ?? '') })) : [];
    const shares = Array.isArray(body.profile?.costCenterSplit) ? (body.profile?.costCenterSplit as Array<Record<string, unknown>>).map((c) => ({ costCenter: String(c.costCenter ?? ''), pct: String(c.pct ?? '') })) : [];
    setChildren(kids);
    setSplit(shares);
    setSavedLists({ children: JSON.stringify(kids), split: JSON.stringify(shares) });
    setSaved(f);
    setVersions(body.history ?? []);
    setAhvCheck(body.ahvCheck ?? null);
    const ra = body.profile?.referenceAge as { date?: string } | null | undefined;
    setRefAge(ra?.date ?? null);
  }, [client, workspaceId]);

  const save = async () => {
    if (workspaceId === null || selected === null) return;
    const patch = patchOf(form, saved);
    const kids = children.filter((c) => (c.firstName ?? '') !== '' || (c.birthDate ?? '') !== '');
    if (JSON.stringify(kids) !== savedLists.children) patch.children = kids.length === 0 ? null : kids.map((c) => ({ firstName: c.firstName, birthDate: c.birthDate }));
    const shares = split.filter((c) => (c.costCenter ?? '') !== '' || (c.pct ?? '') !== '');
    if (JSON.stringify(shares) !== savedLists.split) patch.costCenterSplit = shares.length === 0 ? null : shares.map((c) => ({ costCenter: c.costCenter, pct: Number(c.pct) }));
    if (Object.keys(patch).length === 0) return;
    setBusy(true);
    const res = await client.call('payroll_profile_set', { workspaceId, employeeId: selected.id, profile: patch, idempotencyKey: newKey() });
    setBusy(false);
    if (isErr(res.body)) { setError(res.body); return; }
    await open(selected);
    setSavedNote(true);
  };

  const saveAbsence = async (a: AbsenceRow) => {
    if (workspaceId === null || selected === null) return;
    const edit = absEdit[a.absenceId] ?? { pay: '', inc: '' };
    setBusy(true);
    const res = await client.call('payroll_absence_detail_set', {
      workspaceId,
      absenceId: a.absenceId,
      continuedPayPct: edit.pay === '' ? null : Number(edit.pay),
      incapacityPct: edit.inc === '' ? null : Number(edit.inc),
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) { setError(res.body); return; }
    await open(selected);
    setSavedNote(true);
  };

  const set = (k: string, v: string) => { setSavedNote(false); setForm((f) => ({ ...f, [k]: v })); };

  const pick = (k: string, values: readonly string[], labelOf: (v: string) => string) => (
    <Field label={t(`payrollProfile.field.${k}`)}>
      <Select
        value={form[k] ?? ''}
        onChange={(v) => set(k, v)}
        options={[{ value: '', label: t('payrollProfile.none') }, ...values.map((v) => ({ value: v, label: labelOf(v) }))]}
        ariaLabel={t(`payrollProfile.field.${k}`)}
        disabled={!canManage}
      />
    </Field>
  );

  // `info`: the words behind the (i) beside the label (US-Q04.55: the QST tariff code's format on hover), never a line on the page.
  const text = (k: string, type: 'text' | 'date' | 'number' = 'text', info?: string) => (
    <Field label={t(`payrollProfile.field.${k}`)} {...(info === undefined ? {} : { info })}>
      {type === 'date' ? (
        <DateField draft value={form[k] || null} onChange={(iso) => set(k, iso ?? '')} ariaLabel={t(`payrollProfile.field.${k}`)} disabled={!canManage} />
      ) : (
        <input
          className="field"
          type={type}
          value={form[k] ?? ''}
          onChange={(e) => set(k, e.target.value)}
          aria-label={t(`payrollProfile.field.${k}`)}
          disabled={!canManage}
        />
      )}
    </Field>
  );

  const listEditor = (
    field: 'children' | 'costCenterSplit',
    rows: ListRow[],
    setRows: (next: ListRow[]) => void,
    cells: ReadonlyArray<readonly [string, 'text' | 'date' | 'number']>,
  ) => (
    <fieldset className="payroll-profile-list" aria-label={t(`payrollProfile.field.${field}.title`)}>
      <legend>{t(`payrollProfile.field.${field}.title`)}</legend>
      {rows.map((row, i) => (
        <div key={i} className="payroll-profile-list-row">
          {cells.map(([cell, type]) => {
            const ariaLabel = t(`payrollProfile.field.${field}.${cell}`, { n: String(i + 1) });
            const setCell = (next: string) => { setSavedNote(false); setRows(rows.map((r, j) => (j === i ? { ...r, [cell]: next } : r))); };
            return type === 'date' ? (
              <DateField draft key={cell} value={row[cell] || null} onChange={(iso) => setCell(iso ?? '')} ariaLabel={ariaLabel} disabled={!canManage} />
            ) : (
              <input key={cell} className="field" type={type} value={row[cell] ?? ''} onChange={(e) => setCell(e.target.value)} aria-label={ariaLabel} disabled={!canManage} />
            );
          })}
          <IconButton icon="remove" small context={t(`payrollProfile.field.${field}.title`)} disabled={!canManage} onClick={() => setRows(rows.filter((_, j) => j !== i))} />
        </div>
      ))}
      <IconButton icon="add" small context={t(`payrollProfile.field.${field}.title`)} disabled={!canManage} onClick={() => setRows([...rows, {}])} />
    </fieldset>
  );

  return (
    <section className="payroll-card payroll-profile" aria-labelledby="payroll-profile-h">
      <div className="payroll-card-head">
        <h2 id="payroll-profile-h">{t('payrollProfile.title')}</h2>
      </div>
      {failed !== null ? (
        <ErrorBanner context="read" error={failed} message={t('payrollProfile.err.load')} onRetry={() => void load()} />
      ) : (
        <DataTable
          list={list}
          loading={loading}
          caption={t('payrollProfile.title')}
          onRowClick={(p) => void open(p)}
          rowLabel={(p) => t('payrollProfile.open', { name: `${p.firstName} ${p.lastName}` })}
          isRowCurrent={(p) => selected?.id === p.id}
          skeletonRows={3}
          emptyState={<EmptyState title={t('payrollProfile.empty')} action={onAddPeople !== undefined ? { label: t('hr.action.add'), onClick: onAddPeople } : undefined} />}
        />
      )}

      {selected !== null && (
        <div className="payroll-profile-detail" aria-label={t('payrollProfile.detail', { name: `${selected.firstName} ${selected.lastName}` })}>
          <div className="payroll-card-head">
            <h3>{`${selected.firstName} ${selected.lastName}`}</h3>
            {ahvCheck !== null && (
              <Status
                kind={ahvCheck === 'valid' ? 'success' : ahvCheck === 'invalid' ? 'warn' : 'inactive'}
                label={t(`payrollProfile.ahv.${ahvCheck}`)}
              />
            )}
            <IconButton icon="close" small context={t('payrollProfile.close')} onClick={() => setSelected(null)} />
          </div>
          {error !== null && <ErrorBanner error={error} message={refusalText(t, error, { own: 'payrollProfile.err' })} />}
          <div className="form-stack">
            {TEXT_FIELDS.map((k) => <div key={k}>{text(k)}</div>)}
            {pick('residenceCanton', CANTONS, (v) => v)}
            {pick('workCanton', CANTONS, (v) => v)}
            {text('weeklyHours', 'number')}
            {text('holidayWeeks', 'number')}
            {text('holidayCarryoverDays', 'number')}
            {canSensitive && groupsOn.has('hr.children') &&
              listEditor('children', children, setChildren, [['firstName', 'text'], ['birthDate', 'date']])}
            {groupsOn.has('hr.cost_center_split') &&
              listEditor('costCenterSplit', split, setSplit, [['costCenter', 'text'], ['pct', 'number']])}
            {groupsOn.has('hr.exit_reason') && (
              <>
                {pick('exitReason', EXIT_REASONS, (v) => t(`payrollProfile.exit.${v}`))}
                {text('lastWorkingDay', 'date')}
              </>
            )}
            {canSensitive && groupsOn.has('payroll.source_tax') && (
              <>
                {pick('sourceTax.canton', CANTONS, (v) => v)}
                {text('sourceTax.tariffCode', 'text', t('payrollProfile.field.sourceTax.tariffCodeInfo'))}
                {pick('spouseSwissOrC', YES_NO, (v) => t(`payrollProfile.yesNo.${v}`))}
              </>
            )}
            {canSensitive && groupsOn.has('payroll.cross_border') && (
              <>
                {text('crossBorder.residenceCountry')}
                {pick('crossBorder.certificateOfResidence', YES_NO, (v) => t(`payrollProfile.yesNo.${v}`))}
              </>
            )}
            {canSensitive ? (
              <>
                {text('birthDate', 'date')}
                {pick('sex', SEXES, (v) => t(`payrollProfile.sex.${v}`))}
                {text('nationality')}
                {pick('permit', PERMITS, (v) => v)}
                {pick('civilStatus', CIVIL, (v) => t(`payrollProfile.civil.${v}`))}
                {refAge !== null && (
                  <p className="hr-hint">
                    <Status kind="inactive" label={t('payrollProfile.refAge', { date: formatCalendar(refAge) })} />
                  </p>
                )}
              </>
            ) : (
              <p className="payroll-restricted">
                <Status kind="inactive" label={t('payrollProfile.sensitiveHidden')} />
              </p>
            )}
          </div>
          <div className="payroll-card-head">
            <IconButton
              icon="done"
              name={t('payrollProfile.save')}
              context={`${selected.firstName} ${selected.lastName}`}
              disabled={!canManage || busy}
              onClick={() => void save()}
            />
            {savedNote && <span role="status"><Status kind="success" label={t('payrollProfile.saved')} /></span>}
          </div>
          {groupsOn.has('payroll.absence_pay') && absences.length > 0 && (
            <ul className="payroll-profile-absences" aria-label={t('payrollProfile.absences')}>
              {absences.map((a) => {
                const edit = absEdit[a.absenceId] ?? { pay: '', inc: '' };
                const label = `${t(`hr.absence.kind.${a.kind}`)} ${formatCalendar(a.fromDate)}`;
                const setEdit = (part: 'pay' | 'inc', v: string) => setAbsEdit((m) => ({ ...m, [a.absenceId]: { ...edit, [part]: v } }));
                return (
                  <li key={a.absenceId}>
                    <span>{label}</span>
                    <input
                      className="field"
                      type="number"
                      min={0}
                      max={100}
                      value={edit.pay}
                      onChange={(e) => setEdit('pay', e.target.value)}
                      aria-label={t('payrollProfile.absencePay', { absence: label })}
                      disabled={!canManage}
                    />
                    <input
                      className="field"
                      type="number"
                      min={0}
                      max={100}
                      value={edit.inc}
                      onChange={(e) => setEdit('inc', e.target.value)}
                      aria-label={t('payrollProfile.absenceIncapacity', { absence: label })}
                      disabled={!canManage}
                    />
                    <IconButton icon="done" small name={t('payrollProfile.save')} context={label} disabled={!canManage || busy} onClick={() => void saveAbsence(a)} />
                  </li>
                );
              })}
            </ul>
          )}
          {versions.length > 0 && (
            <ul className="payroll-profile-versions" aria-label={t('payrollProfile.versions')}>
              {versions.map((v) => (
                <li key={v.versionId}>{t('payrollProfile.versionFrom', { date: formatCalendar(v.validFrom) })}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

export default PayrollProfile;
