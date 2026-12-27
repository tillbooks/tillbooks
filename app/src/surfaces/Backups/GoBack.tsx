/**
 * The question before an older state comes back: what returns and what stays out. What the older state lacks stands right
 * below it, as the page's own list. The restore opens a new company beside this one; nothing here is overwritten.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { choicesFor, nameOf, RightsQuestion, type RightChoice, type RightsInBackup, type Row } from '../../components/AgentRights';
import { Segmented } from '../../components/Segmented';
import { SettingSwitch } from '../Settings/SettingControl';
import { VOCABULARY } from '../../components/icons';
import { WholeNumbers } from '../../components/WholeNumbers';
import { PageExplain } from '../../components/PageExplain';
import { formatDate, useI18n } from '../../i18n';
import { formatInstant } from '../../lib/instant';
import { dayOf, type Backup } from './model';

const RestoreGlyph = VOCABULARY.restore.glyph;

export interface GoBackAnswer {
  name: string;
  archive: boolean;
  saveFirst: boolean;
  /** Undefined leaves it to the company's setting. */
  numbers: 'say' | 'after_source' | undefined;
  /** Right by right, only where the company asks. */
  rights?: readonly RightChoice[];
}

export interface GoBackProps {
  workspaceId: string;
  /** The agent's rights in this backup; undefined when they could not be read. */
  rights?: RightsInBackup | undefined;
  /** The book's day. */
  today: string;
  /** Null for a file that is not in this company's list. */
  backup: Backup | null;
  entries: number | null;
  /** The list of what the older state lacks is still being read: nobody goes back before it stands. */
  comparing: boolean;
  /** What the older state lacks, counted by kind; the records stand in the list below. */
  lacks: readonly (readonly [string, string])[];
  companyName: string;
  /** The names the companies here carry already: two books with one name are told apart by nothing but their day. */
  taken: readonly string[];
  defaults: { archive: boolean; saveFirst: boolean; numbers: 'say' | 'after_source' | undefined };
  mayArchive: boolean;
  /** Today's company is in the archive already: nothing can be written there, so no backup before it and no second archiving. */
  archived: boolean;
  busy: boolean;
  onCancel: () => void;
  onGo: (answer: GoBackAnswer) => void;
}

/** The name, with the next free number behind it while a company carries it. */
function freeName(name: string, taken: readonly string[]): string {
  for (let n = 1; ; n += 1) {
    const next = n === 1 ? name : `${name} (${n})`;
    if (!taken.includes(next)) return next;
  }
}

/** What never comes along, in the order it is missed. */
const STAYS_OUT = ['members', 'portal', 'bank', 'agent', 'mail', 'computer'] as const;

type Fact = readonly [string, ReactNode];

function Rows({ title, rows }: { title: string; rows: readonly Fact[] }) {
  return (
    <section className="bkp-col">
      <h3 className="bkp-col-title">{title}</h3>
      <dl className="bkp-facts">
        {rows.map(([what, value], i) => (
          <div key={`${what}${i}`} className="bkp-fact">
            <dt>
              <WholeNumbers text={what} />
            </dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** What the rule in force does with the agent's rights, in the two columns. Under `ask` the card below says it. */
function rightsFacts(rights: RightsInBackup | undefined, t: (key: string, params?: Record<string, string | number>) => string, name: (r: RightsInBackup['powers'][number]) => string): { back: Fact[]; out: Fact[] } {
  // Unknown is said as it was before: they are given again.
  if (rights === undefined) return { back: [], out: [[t('backups.back.out.agent.what'), t('backups.back.out.agent.how')]] };
  const what = t('backups.back.rights.what');
  const count = (rows: readonly unknown[]) => rows.length;
  if (rights.rule === 'ask' || rights.powers.length === 0) return { back: [], out: [] };
  if (rights.rule === 'off') return { back: [], out: [[what, t('backups.back.rights.off', { count: count(rights.powers) })]] };
  const comes = rights.powers.filter((r) => r.staysOff !== true);
  const dials = rights.powers.filter((r) => r.kind === 'dial');
  const left = rights.powers.filter((r) => r.staysOff === true && r.kind !== 'dial');
  return {
    back: comes.length === 0 ? [] : [[what, t('backups.back.rights.asBackup', { count: count(comes) })]],
    out: [...(left.length === 0 ? [] : [[what, t('backups.back.rights.off', { count: count(left) })] as Fact]), ...(dials.length === 0 ? [] : [[dials.map(name).join(', '), t('backups.back.rights.asks')] as Fact])],
  };
}

export function GoBack({ workspaceId, rights, today, backup, entries, comparing, lacks, companyName, taken, defaults, mayArchive, archived, busy, onCancel, onGo }: GoBackProps) {
  const { t, locale } = useI18n();
  const id = useId();
  const day = backup === null ? null : formatDate(dayOf(backup.createdAt));
  const [name, setName] = useState(() => freeName(day === null ? t('data.restore.defaultName') : t('backups.back.defaultName', { company: companyName, day }), taken));
  const [archive, setArchive] = useState(defaults.archive && mayArchive && !archived);
  const [saveFirst, setSaveFirst] = useState(defaults.saveFirst && !archived);
  const [numbers, setNumbers] = useState(defaults.numbers);
  // The company's setting may arrive after the question opened; a choice made here stays.
  const [chosen, setChosen] = useState(false);
  useEffect(() => {
    if (!chosen) setNumbers(defaults.numbers);
  }, [defaults.numbers, chosen]);
  const [asked, setAsked] = useState<readonly Row[]>(() => (rights?.rule === 'ask' ? rights.powers.map((right) => ({ right, on: false })) : []));
  const facts = rightsFacts(rights, t, (r) => nameOf(t, r, locale));
  // The button that opened the question is gone: a keyboard goes on from its title.
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);

  return (
    <section className="bkp-ask" aria-labelledby={`${id}-title`} onKeyDown={(e) => e.key === 'Escape' && !e.defaultPrevented && !busy && e.currentTarget.querySelector('[aria-expanded="true"]:not(.ar-fold)') === null && onCancel()}>
      <h2 ref={title} tabIndex={-1} id={`${id}-title`} className="bkp-ask-title">
        {backup === null ? t('backups.back.titleFile') : t('backups.back.title', { at: formatInstant(backup.createdAt) })}
      </h2>
      <div className="bkp-cols">
        <div className="bkp-col-pair">
          <Rows
            title={t('backups.back.returns')}
            rows={[
              [t('backups.kinds.entry'), entries ?? ''],
              [t('backups.back.records'), day === null ? t('backups.back.asInFile') : t('backups.back.asOf', { day })],
              [t('backups.back.settings'), t('backups.back.same')],
              ...facts.back,
            ]}
          />
          {lacks.length > 0 && <Rows title={t('backups.back.lacks')} rows={lacks} />}
        </div>
        <Rows title={t('backups.back.staysOut')} rows={STAYS_OUT.flatMap((k): Fact[] => (k === 'agent' ? facts.out : [[t(`backups.back.out.${k}.what`), t(`backups.back.out.${k}.how`)]]))} />
      </div>
      <div className="bkp-choices">
        {!archived && (
          <div className="bkp-choice">
            <span id={`${id}-today`}>{t('backups.back.today')}</span>
            <Segmented
              labelledBy={`${id}-today`}
              value={archive ? 'archive' : 'open'}
              options={[
                { value: 'open', label: t('backups.back.stayOpen') },
                { value: 'archive', label: t('backups.back.archive'), ...(mayArchive ? {} : { disabled: true, reason: t('data.denied.body', { right: t('capability.manage_settings') }) }) },
              ]}
              onChange={(v) => setArchive(v === 'archive')}
            />
          </div>
        )}
        {!archived && (
          <div className="bkp-choice">
            <span id={`${id}-save`}>{t('backups.back.saveFirst')}</span>
            <SettingSwitch on={saveFirst} onToggle={() => setSaveFirst((x) => !x)} labelledBy={`${id}-save`} />
          </div>
        )}
        {numbers !== undefined && (
          <div className="bkp-choice">
            <span className="bkp-label">
              <span id={`${id}-numbers`}>{t('backups.back.numbers')}</span>
              <PageExplain of="backNumbers" help={{ label: t('backups.back.numbersHelp'), title: t('backups.back.numbers') }} />
            </span>
            <Segmented
              labelledBy={`${id}-numbers`}
              value={numbers}
              options={[
                { value: 'say', label: t('backups.back.numbersThen') },
                { value: 'after_source', label: t('backups.back.numbersAfter') },
              ]}
              onChange={(v) => {
                setChosen(true);
                setNumbers(v);
              }}
            />
          </div>
        )}
      </div>
      {rights?.rule === 'ask' && <RightsQuestion workspaceId={workspaceId} rows={asked} onRows={setAsked} offers={rights.addable} more={rights.more} today={today} />}
      <div className="bkp-foot">
        <label className="bkp-choice bkp-choice--name" htmlFor={`${id}-name`}>
          <span>{t('backups.back.name')}</span>
          <input id={`${id}-name`} className="field" type="text" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <span className="bkp-acts">
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={onCancel}>
            {t('backups.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || comparing || name.trim() === ''}
            onClick={() => onGo({ name: name.trim(), archive, saveFirst, numbers: chosen ? numbers : undefined, ...(rights?.rule === 'ask' ? { rights: choicesFor(asked) } : {}) })}
          >
            <RestoreGlyph size={16} />
            {t('backups.goBack')}
          </button>
        </span>
      </div>
    </section>
  );
}
