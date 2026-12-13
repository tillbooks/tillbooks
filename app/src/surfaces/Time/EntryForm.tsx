/**
 * D239: the time entry form, for a new entry (Zeit nachtragen) and for an edit. Its groups are the G23 `time_entry`
 * form (pj-set-forms): Erfassung always, Tätigkeit, Phase and Notiz by default, and From/To, the billed time, the
 * reference, the contact person and travel only when the workspace switches them on. A hidden group sends nothing,
 * so an edit never empties a value the form does not show.
 *
 * The duration reads `1,5`, `1:30` or `90` through the engine's own parser (pj-te-duration), so the screen and the
 * engine cannot disagree about what was typed. Every control is the shared `Select` or a native input; no helper
 * sentence explains a field (the label and the placeholder carry it).
 */
import { useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT } from '../../i18n';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { parseDuration } from '../../../../src/core/time/duration.js';
import { formatMinutes, type TimeEntry } from './model';
import { shows, type ShownGroups } from './timeSettings';
import { bookDayOf } from '../../lib/bookDay';

export interface Ref {
  id: string;
  label: string;
}

export interface EntryFormProps {
  workspaceId: string;
  mode: 'log' | 'edit';
  entry?: TimeEntry;
  projects: readonly Ref[];
  activities: readonly Ref[];
  contacts: readonly Ref[];
  groups: ShownGroups;
  saving: boolean;
  onSubmit: (payload: Record<string, unknown>) => void;
  onCancel: () => void;
}

interface Draft {
  projectId: string;
  date: string;
  duration: string;
  billable: boolean;
  itemId: string;
  phaseId: string;
  notes: string;
  from: string;
  to: string;
  billed: string;
  externalRef: string;
  contactPersonId: string;
  travelMinutes: string;
  travelKm: string;
  travelCost: string;
}

function draftOf(entry: TimeEntry | undefined): Draft {
  return {
    projectId: entry?.projectId ?? '',
    date: entry === undefined || entry === null ? '' : bookDayOf(entry.startedAt),
    duration: entry?.minutes == null ? '' : formatMinutes(entry.minutes),
    billable: entry?.billable ?? true,
    itemId: entry?.itemId ?? '',
    phaseId: entry?.phaseId ?? '',
    notes: entry?.notes ?? '',
    from: '',
    to: '',
    billed: entry?.billableMinutes == null ? '' : formatMinutes(entry.billableMinutes),
    externalRef: entry?.externalRef ?? '',
    contactPersonId: entry?.contactPersonId ?? '',
    travelMinutes: entry?.travelMinutes == null ? '' : formatMinutes(entry.travelMinutes),
    travelKm: entry?.travelKm == null ? '' : String(entry.travelKm),
    travelCost: entry?.travelCostMinor == null ? '' : (entry.travelCostMinor / 100).toFixed(2),
  };
}

/** A local day plus a local clock time as a UTC instant (the browser's zone is the person's). */
function instantOf(date: string, time: string): string {
  return new Date(`${date}T${time}`).toISOString();
}

export function EntryForm({ workspaceId, mode, entry, projects, activities, contacts, groups, saving, onSubmit, onCancel }: EntryFormProps) {
  const t = useT();
  const client = useClient();
  const [d, setD] = useState<Draft>(() => draftOf(entry));
  const [phases, setPhases] = useState<Ref[]>([]);
  const [bad, setBad] = useState<string | null>(null);
  const set = (patch: Partial<Draft>) => setD((prev) => ({ ...prev, ...patch }));

  const fromTo = shows(groups, 'from_to');
  // pj-te-phase: the phases of the chosen project.
  useEffect(() => {
    let live = true;
    if (!shows(groups, 'phase') || d.projectId === '') {
      setPhases([]);
      return undefined;
    }
    void client.call('project_get', { workspaceId, projectId: d.projectId }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const raw = (body as unknown as { phases?: { id: string; name: string }[]; project?: { phases?: { id: string; name: string }[] } });
      const list = raw.phases ?? raw.project?.phases ?? [];
      setPhases(list.map((p) => ({ id: p.id, label: p.name })));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, d.projectId, groups]);

  const projectOptions = useMemo(
    () => [{ value: '', label: t('time.field.projectPlaceholder') }, ...projects.map((p) => ({ value: p.id, label: p.label }))],
    [projects, t],
  );

  const submit = () => {
    setBad(null);
    const payload: Record<string, unknown> = {};
    if (mode === 'log') payload.projectId = d.projectId;
    else if (entry !== undefined && d.projectId !== entry.projectId) payload.projectId = d.projectId;
    const timed = fromTo && d.from !== '' && d.to !== '';
    if (timed) {
      payload.startedAt = instantOf(d.date, d.from);
      if (mode === 'log') payload.endedAt = instantOf(d.date, d.to);
      else payload.minutes = Math.round((Date.parse(instantOf(d.date, d.to)) - Date.parse(instantOf(d.date, d.from))) / 60000);
    } else {
      const minutes = parseDuration(d.duration);
      if (minutes === null) {
        setBad('duration');
        return;
      }
      payload.minutes = minutes;
      if (mode === 'log' || (entry !== undefined && d.date !== bookDayOf(entry.startedAt))) payload.startedAt = d.date;
    }
    payload.billable = d.billable;
    if (shows(groups, 'notes')) payload.notes = d.notes === '' ? (mode === 'edit' ? null : undefined) : d.notes;
    if (shows(groups, 'activity') && activities.length > 0) payload.itemId = d.itemId === '' ? (mode === 'edit' ? null : undefined) : d.itemId;
    if (shows(groups, 'phase') && phases.length > 0) payload.phaseId = d.phaseId === '' ? (mode === 'edit' ? null : undefined) : d.phaseId;
    if (shows(groups, 'billable_split') && d.billed !== '') {
      const billed = parseDuration(d.billed);
      if (billed === null && d.billed.trim() !== '0') {
        setBad('duration');
        return;
      }
      payload.billableMinutes = billed ?? 0;
    }
    if (shows(groups, 'external') && d.externalRef !== '') payload.externalRef = d.externalRef;
    if (shows(groups, 'contact') && d.contactPersonId !== '') payload.contactPersonId = d.contactPersonId;
    if (shows(groups, 'travel')) {
      if (d.travelMinutes !== '') payload.travelMinutes = parseDuration(d.travelMinutes) ?? 0;
      if (d.travelKm !== '') payload.travelKm = Math.max(0, Math.round(Number(d.travelKm)));
      if (d.travelCost !== '') payload.travelCostMinor = Math.max(0, Math.round(Number(d.travelCost.replace(',', '.')) * 100));
    }
    for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
    onSubmit(payload);
  };

  return (
    <form
      className="time-editor"
      aria-label={mode === 'log' ? t('time.action.log') : t('time.editor.label')}
      onSubmit={(e) => {
        e.preventDefault();
        if (d.date === '') return;
        submit();
      }}
    >
      <div className="time-field">
        <span>{t('time.field.project')}</span>
        <Select value={d.projectId} onChange={(val) => set({ projectId: val, phaseId: '' })} options={projectOptions} ariaLabel={t('time.field.project')} />
      </div>
      <label className="time-field">
        <span>{t('time.field.date')}</span>
        <DateField value={d.date === '' ? null : d.date} onChange={(iso) => set({ date: iso ?? '' })} ariaLabel={t('time.field.date')} />
      </label>
      {fromTo && (
        <>
          <label className="time-field">
            <span>{t('time.field.from')}</span>
            <input className="field" type="time" value={d.from} onChange={(e) => set({ from: e.target.value })} />
          </label>
          <label className="time-field">
            <span>{t('time.field.to')}</span>
            <input className="field" type="time" value={d.to} onChange={(e) => set({ to: e.target.value })} />
          </label>
        </>
      )}
      {!(fromTo && d.from !== '' && d.to !== '') && (
        <label className="time-field">
          <span>{t('time.field.duration')}</span>
          <input
            className="field t-money"
            type="text"
            inputMode="decimal"
            placeholder="1:30"
            value={d.duration}
            aria-invalid={bad === 'duration' ? true : undefined}
            onChange={(e) => set({ duration: e.target.value })}
            required
          />
        </label>
      )}
      <label className="time-field time-field--check">
        <input type="checkbox" checked={d.billable} onChange={(e) => set({ billable: e.target.checked })} />
        <span>{t('time.field.billable')}</span>
      </label>
      {shows(groups, 'billable_split') && (
        <label className="time-field">
          <span>{t('time.field.billableMinutes')}</span>
          <input className="field t-money" type="text" inputMode="decimal" placeholder="1:15" value={d.billed} onChange={(e) => set({ billed: e.target.value })} />
        </label>
      )}
      {shows(groups, 'activity') && activities.length > 0 && (
        <div className="time-field">
          <span>{t('time.field.activity')}</span>
          <Select
            value={d.itemId}
            onChange={(val) => set({ itemId: val })}
            options={[{ value: '', label: t('time.field.activityNone') }, ...activities.map((a) => ({ value: a.id, label: a.label }))]}
            ariaLabel={t('time.field.activity')}
          />
        </div>
      )}
      {shows(groups, 'phase') && phases.length > 0 && (
        <div className="time-field">
          <span>{t('time.field.phase')}</span>
          <Select
            value={d.phaseId}
            onChange={(val) => set({ phaseId: val })}
            options={[{ value: '', label: t('time.field.phaseNone') }, ...phases.map((p) => ({ value: p.id, label: p.label }))]}
            ariaLabel={t('time.field.phase')}
          />
        </div>
      )}
      {shows(groups, 'notes') && (
        <label className="time-field">
          <span>{t('time.field.notes')}</span>
          <input className="field" type="text" value={d.notes} onChange={(e) => set({ notes: e.target.value })} />
        </label>
      )}
      {shows(groups, 'external') && (
        <label className="time-field">
          <span>{t('time.field.externalRef')}</span>
          <input className="field" type="text" value={d.externalRef} onChange={(e) => set({ externalRef: e.target.value })} />
        </label>
      )}
      {shows(groups, 'contact') && (
        <div className="time-field">
          <span>{t('time.field.contactPerson')}</span>
          <Select
            value={d.contactPersonId}
            onChange={(val) => set({ contactPersonId: val })}
            options={[{ value: '', label: t('time.field.contactNone') }, ...contacts.map((c) => ({ value: c.id, label: c.label }))]}
            ariaLabel={t('time.field.contactPerson')}
          />
        </div>
      )}
      {shows(groups, 'travel') && (
        <>
          <label className="time-field">
            <span>{t('time.field.travelMinutes')}</span>
            <input className="field t-money" type="text" inputMode="decimal" value={d.travelMinutes} onChange={(e) => set({ travelMinutes: e.target.value })} />
          </label>
          <label className="time-field">
            <span>{t('time.field.travelKm')}</span>
            <input className="field t-money" type="number" min={0} value={d.travelKm} onChange={(e) => set({ travelKm: e.target.value })} />
          </label>
          <label className="time-field">
            <span>{t('time.field.travelCost')}</span>
            <input className="field t-money" type="text" inputMode="decimal" value={d.travelCost} onChange={(e) => set({ travelCost: e.target.value })} />
          </label>
        </>
      )}
      {bad === 'duration' && (
        <p className="time-hint" role="alert">
          {t('time.error.duration')}
        </p>
      )}
      <div className="time-editor-actions">
        <button type="submit" className="btn btn--secondary btn--sm" disabled={saving}>
          {t('time.editor.save')}
        </button>
        <button type="button" className="btn btn--ghost btn--sm" onClick={onCancel}>
          {t('time.editor.discard')}
        </button>
      </div>
    </form>
  );
}
