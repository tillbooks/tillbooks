/**
 * E02 Personal, layout C «Pro Person» (`spesen.page_layout: person`, the owner's second layout of 25.11.2026,
 * `docs/planning/artifacts/ui-pass-2511/areas/spesen.js`, after Kontakte C, D231: list and record side by side).
 *
 * Left, the people (not archived): the name, what the engine says they are still owed, their Pensum, how many claims
 * are still in play, and a warning glyph when no contact is linked (no claim of theirs can be approved). Right, the
 * chosen person: the name, «Pensum · seit Eintritt», and three tabs: Spesen (the list of layout A, one person's,
 * a claim opens below its row), Abwesenheiten (one person's) and Stammdaten (the record, the same editor).
 *
 * Every read and write is the tabs' own (`ClaimsTab`, `AbsencesTab`, `EmployeesTab`), so each verb, refusal and
 * permission gate holds here unchanged; the left list reads the page summary. An empty roster shows the roster's
 * own empty state, whose action adds the first person. On a narrow screen the two columns stack.
 */
import { useEffect, useState } from 'react';

import { useT, formatDate, formatMoney } from '../../i18n';
import { Tabs } from '../../components/Tabs';
import { WarnTriangleGlyph } from '../../components/icons';
import { Skeleton } from '../../components/states';
import { AbsencesTab } from './AbsencesTab';
import { ClaimsTab } from './ClaimsTab';
import { EmployeesTab } from './EmployeesTab';
import type { HrCommand } from './model';
import { openClaimsOf, type PersonalSummary } from './summary';

type PersonTab = 'claims' | 'absences' | 'record';

export interface PersonViewProps {
  summary: PersonalSummary | null;
  /** The head's `+ Spesen`: a new claim for the chosen person. */
  command: HrCommand | null;
  onCommandDone: () => void;
  onChanged: () => void;
}

export function PersonView({ summary, command, onCommandDone, onChanged }: PersonViewProps) {
  const t = useT();
  const [chosen, setChosen] = useState<string | null>(null);
  const [tab, setTab] = useState<PersonTab>('claims');
  // The `+ Spesen` lands on the Spesen tab, where the new-claim dialog lives (and stays there once it is open).
  useEffect(() => {
    if (command !== null && command.kind === 'add') setTab('claims');
  }, [command]);

  if (summary === null) return <Skeleton rows={4} />;
  const people = (summary.employees ?? []).filter((e) => !e.archived);
  // No roster (or none readable): the roster's own list, whose empty state adds the first person.
  if (people.length === 0) return <EmployeesTab command={command} onCommandDone={onCommandDone} onChanged={onChanged} />;

  const person = people.find((e) => e.id === chosen) ?? people[0];
  if (person === undefined) return null;
  const activeTab: PersonTab = command !== null && command.kind === 'add' ? 'claims' : tab;
  const name = (first: string, last: string) => `${first} ${last}`.trim();
  const claimCount = summary.claims?.filter((c) => c.employeeId === person.id).length ?? null;
  const absenceCount = summary.absences?.filter((a) => a.employeeId === person.id && a.status !== 'cancelled').length ?? null;
  const label = (key: string, n: number | null) => (n === null ? t(key) : `${t(key)} ${n}`);

  return (
    <div className="hr-split">
      <nav className="hr-people" aria-label={t('hr.tab.employees')}>
        {people.map((e) => {
          const owed = summary.owed?.get(e.id) ?? null;
          const open = openClaimsOf(summary, e.id);
          return (
            <button
              key={e.id}
              type="button"
              className="hr-person"
              aria-current={e.id === person.id ? 'true' : undefined}
              onClick={() => {
                setChosen(e.id);
              }}
            >
              <span className="hr-person__name">{name(e.firstName, e.lastName)}</span>
              <span className="t-num">{owed !== null && owed !== 0 ? formatMoney(owed, summary.currency) : ''}</span>
              <span className="hr-person__meta">
                <span>{`${e.employmentPct} %`}</span>
                {open > 0 && <span>{t('hr.person.open', { n: String(open) })}</span>}
                {e.contactId === null && (
                  <span className="hr-glyph hr-glyph--warn" role="img" aria-label={t('hr.employee.contactMissing')} title={t('hr.employee.contactMissing')}>
                    <WarnTriangleGlyph size={14} />
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </nav>

      <div className="hr-pane">
        <h2 className="hr-pane__name">{name(person.firstName, person.lastName)}</h2>
        <p className="hr-mute hr-pane__meta">
          {person.startsOn !== '' ? t('hr.person.meta', { pct: String(person.employmentPct), since: formatDate(person.startsOn) }) : `${person.employmentPct} %`}
        </p>
        <Tabs
          key={person.id}
          label={name(person.firstName, person.lastName)}
          activeId={activeTab}
          onChange={(id) => setTab(id === 'absences' || id === 'record' ? id : 'claims')}
          tabs={[
            {
              id: 'claims',
              label: label('hr.tab.claims', claimCount),
              panel: activeTab === 'claims' ? <ClaimsTab employeeId={person.id} command={command} onCommandDone={onCommandDone} onChanged={onChanged} /> : null,
            },
            { id: 'absences', label: label('hr.tab.absences', absenceCount), panel: activeTab === 'absences' ? <AbsencesTab employeeId={person.id} onChanged={onChanged} /> : null },
            { id: 'record', label: t('hr.person.record'), panel: activeTab === 'record' ? <EmployeesTab only={person.id} onChanged={onChanged} /> : null },
          ]}
        />
      </div>
    </div>
  );
}
