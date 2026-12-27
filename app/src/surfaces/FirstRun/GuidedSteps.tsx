/**
 * The three short steps after «Anlegen» (pick B, 23.12.2026): what somebody brings, the bank, done. Nothing here is
 * compulsory: «Später» goes on without the step, and what is left stands on «Einrichten». Every act is a verb the agent
 * has too, so a step done there arrives here (`FirstRun` hears it) and moves on.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

import { FileDrop } from '../../components/FileDrop';
import { IconButton } from '../../components/IconButton';
import { ErrorBanner, refusalText } from '../../components/states';
import {
  AgentMarkGlyph,
  BankGlyph,
  ChevronDownGlyph,
  ChevronRightGlyph,
  CompanyGlyph,
  DoneCheckGlyph,
  FileGlyph,
  PlusGlyph,
  UploadGlyph,
  WarnTriangleGlyph,
} from '../../components/icons';
import { NAV_ITEMS } from '../../app/nav';
import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err, type TillClient } from '../../lib/client';
import { uploadSourceFile } from '../../lib/source-files';
import { SETUP_SOURCES } from '../../../../src/core/onboarding/firstRunSettings.js';
import { ImportDialog } from '../Bank/ImportDialog';
import { formatIban, ibanOfCamt, type BankAccountOption } from '../Bank/model';
import { NEEDS, canGoOn, dataWhole, ibanHolds, ibanTaken, type AgentSeen, type BroughtFile, type GuidedStep, type Memory, type Source } from './guided';

const BANK_FILES = '.xml,text/xml,application/xml,.sta,.mt940,.txt,.csv,text/csv,text/plain,.xlsx,.xls';
/** The reasons a file is not read that have their own words; any other says only that it is no table. */
const REASONS = new Set(['encrypted', 'corrupt', 'no_header_row', 'too_large', 'not_uploaded', 'statement', 'picture']);

export interface Program {
  id: string;
  label: string;
  dataClasses: string[];
}

const newKey = (what: string): string => `start-${what}-${crypto.randomUUID()}`;

/** The programs of `migration_list_source_adapters`, without the two bare file formats and without what the company switched off. */
export function programsOf(body: unknown, allowed: readonly string[]): Program[] {
  const list = (body as { adapters?: unknown }).adapters;
  if (!Array.isArray(list)) return [];
  return (list as Program[])
    .filter((a) => (SETUP_SOURCES as readonly string[]).includes(a.id) && (allowed.length === 0 || allowed.includes(a.id)))
    .map((a) => ({ id: a.id, label: a.label.replace(/\s+(\(|- ).*$/, ''), dataClasses: a.dataClasses }));
}

/** Upload one file and ask what it is. Only a table is read here; a bank statement belongs to the next step. */
async function bring(client: TillClient, workspaceId: string, file: File): Promise<BroughtFile> {
  const base = { fileId: '', filename: file.name, dataClasses: [], rowCount: 0 };
  if (/\.xml$/i.test(file.name) && ibanOfCamt(await file.text()) !== null) return { ...base, problem: 'statement' };
  const up = await uploadSourceFile(client, workspaceId, file);
  if (!up.ok) return { ...base, problem: up.reason === 'tooLarge' ? 'too_large' : 'not_uploaded' };
  if (/^image\//.test(file.type) || /\.(heic|jpe?g|png|webp|pdf)$/i.test(file.name)) return { ...base, fileId: up.file.fileId, problem: 'picture' };
  const { body } = await client.call('migration_discover_source', { workspaceId, fileIds: [up.file.fileId] });
  if (isErr(body)) return { ...base, fileId: up.file.fileId, problem: body.error };
  const found = body as unknown as { files?: { dataClasses?: string[]; rowCount?: number }[]; failures?: { error?: string; reason?: string }[] };
  const files = found.files ?? [];
  const failure = found.failures?.[0];
  if (files.length === 0) return { ...base, fileId: up.file.fileId, problem: failure?.reason ?? failure?.error ?? 'unreadable' };
  return {
    ...base,
    fileId: up.file.fileId,
    // A header the import knows names ONE kind; several only say what such a file could hold, so none is claimed.
    dataClasses: [...new Set(files.flatMap((f) => (f.dataClasses?.length === 1 ? f.dataClasses : [])))],
    rowCount: files.reduce((sum, f) => sum + (f.rowCount ?? 0), 0),
    problem: null,
  };
}

export interface GuidedStepsProps {
  step: Exclude<GuidedStep, 'company'>;
  workspaceId: string;
  companyName: string;
  kindName: string | null;
  programs: readonly Program[];
  memory: Memory;
  onMemory: (next: (m: Memory) => Memory) => void;
  agent: AgentSeen | null;
  /** Show one unreadable file to the agent. */
  onShowAgent: (filename: string) => void;
  onGo: (step: GuidedStep) => void;
  /** Leave the guided start for a page; the start is then finished. */
  onLeave: (to: string, state?: unknown) => void;
}

export function GuidedSteps(props: GuidedStepsProps) {
  const { step } = props;
  const top = useRef<HTMLDivElement>(null);
  const seen = useRef(step);
  // A new step is a new page to a person who hears it: the focus moves to it, never on the first drawing.
  useEffect(() => {
    if (seen.current !== step) top.current?.focus();
    seen.current = step;
  }, [step]);
  return (
    <div ref={top} tabIndex={-1} className="firstrun-step" data-step={step}>
      {step === 'data' ? <DataStep {...props} /> : step === 'bank' ? <BankStep {...props} /> : <DoneStep {...props} />}
    </div>
  );
}

function Foot({ onBack, onLater, onNext, canNext, busy }: { onBack: () => void; onLater: () => void; onNext: () => void; canNext: boolean; busy: boolean }) {
  const { t } = useI18n();
  return (
    <div className="firstrun-steps-foot">
      <button type="button" className="btn btn--ghost" onClick={onBack}>
        {t('firstrun.guided.back')}
      </button>
      <span className="firstrun-steps-gap" />
      <button type="button" className="btn btn--ghost" disabled={busy} onClick={onLater}>
        {t('firstrun.guided.later')}
      </button>
      <button type="button" className="btn btn--primary firstrun-ink" disabled={busy || !canNext} onClick={onNext}>
        {t('firstrun.guided.next')}
      </button>
    </div>
  );
}

// --- Daten --------------------------------------------------------------------------------------------------------

function DataStep({ workspaceId, programs, memory, onMemory, onShowAgent, onGo }: GuidedStepsProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const { brought, like } = memory;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = (n: number): string => n.toLocaleString(locale);

  const choose = (source: Source): void => {
    setError(null);
    onMemory((m) => ({ ...m, brought: m.brought.source === source && (source === 'program' || source === 'files') ? { ...m.brought, source: null } : { ...m.brought, source } }));
  };
  const program = (id: string): void => onMemory((m) => ({ ...m, brought: { ...m.brought, program: id } }));

  const add = async (files: File[], replace?: string): Promise<void> => {
    setBusy(true);
    for (const file of files) {
      const row = await bring(client, workspaceId, file);
      onMemory((m) => {
        const kept = m.brought.files.filter((f) => f.filename !== replace && f.filename !== row.filename);
        return { ...m, brought: { ...m.brought, files: [...kept, row] } };
      });
    }
    setBusy(false);
  };
  /** The cross takes the file off this list only: it stays in the book, where a move or a page may already use it. */
  const drop = (filename: string): void => {
    setError(null);
    onMemory((m) => ({ ...m, brought: { ...m.brought, files: m.brought.files.filter((f) => f.filename !== filename) } }));
  };

  /** The settings, own fields, views and rules of the company before (the rules arrive switched off), through the same preview and apply Konfiguration uses: all of it or nothing. */
  const takeOver = async (): Promise<boolean> => {
    if (like === null) return true;
    const pkg = await client.call('config_export', { workspaceId: like.workspaceId, ownViews: true });
    if (isErr(pkg.body)) return false;
    const parcel = (pkg.body as { package?: unknown }).package;
    const diff = await client.call('config_diff', { workspaceId, package: parcel });
    if (isErr(diff.body)) return false;
    const applied = await client.call('config_apply', { workspaceId, package: parcel, expectPreviewSha256: (diff.body as { previewSha256?: unknown }).previewSha256, idempotencyKey: newKey('like') });
    return !isErr(applied.body);
  };

  const next = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    if (brought.source === 'like' && !(await takeOver())) {
      setBusy(false);
      setError(t('firstrun.guided.data.like_failed', { name: like?.name ?? '' }));
      return;
    }
    // The answer «Neu oder Umzug?» of the page Einrichten: a mover then finds the steps of the move there.
    const answer = brought.source === 'none' ? 'new' : brought.source === 'program' ? (brought.program === 'bexio_csv' ? 'bexio' : 'other') : null;
    if (answer !== null) await client.call('settings_set', { workspaceId, key: 'setup.source', value: answer, idempotencyKey: newKey('source') });
    setBusy(false);
    onGo('bank');
  };

  const chosen = programs.find((p) => p.id === brought.program);
  const needs = chosen === undefined ? [] : NEEDS.filter((n) => chosen.dataClasses.includes(n));
  const fileOf = (need: string): BroughtFile | undefined => brought.files.find((f) => f.problem === null && f.dataClasses.includes(need));
  /** A file that fills no named place still shows: unreadable, or something the list does not ask for. */
  const others = brought.files.filter((f) => f.problem !== null || !needs.some((n) => f.dataClasses.includes(n)));

  const row = (key: Source, glyph: ReactNode, label: string): ReactNode => {
    const on = brought.source === key;
    const opens = key === 'program' || key === 'files';
    return (
      <button type="button" className="firstrun-row" {...(opens ? { 'aria-expanded': on } : { 'aria-pressed': on })} onClick={() => choose(key)}>
        {glyph}
        <span className="firstrun-row-name">{label}</span>
        {opens ? on ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} /> : on ? <DoneCheckGlyph size={16} /> : null}
      </button>
    );
  };
  const fileRow = (f: BroughtFile): ReactNode => (
    <li key={f.filename} className="firstrun-file">
      <FileGlyph size={16} />
      <span className="firstrun-file-text">
        <span className="firstrun-file-name">{f.filename}</span>
        {f.problem === null ? (
          <span className="firstrun-file-fact">{f.dataClasses.length === 0
              ? t('firstrun.guided.data.unknown', { rows: count(f.rowCount) })
              : t('firstrun.guided.data.read', { what: f.dataClasses.map((c) => t(`migration.dataClass.${c}`)).join(', '), rows: count(f.rowCount) })}</span>
        ) : (
          <span className="firstrun-file-fact firstrun-file-fact--warn">
            <WarnTriangleGlyph size={16} />
            {t(`firstrun.guided.data.problem.${REASONS.has(f.problem) ? f.problem : 'unreadable'}`)}
          </span>
        )}
      </span>
      <IconButton quiet={false} icon="close" small name={t('firstrun.guided.data.leave')} context={f.filename} onClick={() => drop(f.filename)} />
      {f.problem !== null && f.problem !== 'statement' && (
        <span className="firstrun-file-acts">
          <FileDrop variant="button" label={t('firstrun.guided.data.other_format')} disabled={busy} onFiles={(files) => void add(files.slice(0, 1), f.filename)} />
          <button type="button" className="btn btn--secondary" onClick={() => onShowAgent(f.filename)}>
            {t('firstrun.guided.data.show_agent')}
          </button>
        </span>
      )}
    </li>
  );
  const zone = (prompt: string): ReactNode => <FileDrop multiple disabled={busy} prompt={busy ? t('firstrun.guided.data.reading') : prompt} onFiles={(files) => void add(files)} />;

  return (
    <>
      <h2 className="firstrun-step-title">{t('firstrun.guided.data.title')}</h2>
      <div className="firstrun-rows">
        {like !== null && row('like', <CompanyGlyph size={16} />, t('firstrun.guided.data.like', { name: like.name }))}
        {row('none', <PlusGlyph size={16} />, t('firstrun.guided.data.none'))}
        {row('program', <FileGlyph size={16} />, t('firstrun.guided.data.program'))}
        {brought.source === 'program' && (
          <div className="firstrun-under">
            <div className="firstrun-programs" role="group" aria-label={t('firstrun.guided.data.program')}>
              {[...programs, { id: 'other', label: t('firstrun.guided.data.other'), dataClasses: [] }].map((p) => (
                <button key={p.id} type="button" className="firstrun-tile" aria-pressed={brought.program === p.id} data-checked={brought.program === p.id ? '' : undefined} onClick={() => program(p.id)}>
                  {p.label}
                </button>
              ))}
            </div>
            {brought.program !== null && (
              <>
                {(needs.length > 0 || others.length > 0) && (
                  <ul className="firstrun-files">
                    {needs.map((n) => {
                      const f = fileOf(n);
                      return (
                        <li key={n} className="firstrun-file">
                          {f === undefined ? <FileGlyph size={16} /> : <DoneCheckGlyph size={16} />}
                          <span className="firstrun-file-need">{t(`migration.dataClass.${n}`)}</span>
                          <span className={`firstrun-file-fact${f === undefined ? ' firstrun-file-fact--missing' : ''}`}>
                            {f === undefined ? t('firstrun.guided.data.missing') : t('firstrun.guided.data.rows', { rows: count(f.rowCount) })}
                          </span>
                          {f !== undefined && <IconButton quiet={false} icon="close" small name={t('firstrun.guided.data.leave')} context={f.filename} onClick={() => drop(f.filename)} />}
                        </li>
                      );
                    })}
                    {others.map(fileRow)}
                  </ul>
                )}
                {(needs.length === 0 || needs.some((n) => fileOf(n) === undefined)) &&
                  zone(chosen === undefined ? t('firstrun.guided.data.drop_any') : t('firstrun.guided.data.drop_from', { program: chosen.label }))}
              </>
            )}
          </div>
        )}
        {row('files', <UploadGlyph size={16} />, t('firstrun.guided.data.files'))}
        {brought.source === 'files' && (
          <div className="firstrun-under">
            {brought.files.length > 0 && <ul className="firstrun-files">{brought.files.map(fileRow)}</ul>}
            {zone(t('firstrun.guided.data.drop'))}
          </div>
        )}
      </div>
      {error !== null && <ErrorBanner message={error} />}
      <Foot busy={busy} canNext={canGoOn(brought)} onBack={() => onGo('company')} onLater={() => onGo('bank')} onNext={() => void next()} />
    </>
  );
}

// --- Bank ---------------------------------------------------------------------------------------------------------

function BankStep({ workspaceId, memory, onMemory, onGo, onLeave }: GuidedStepsProps) {
  const { t } = useI18n();
  const client = useClient();
  const [iban, setIban] = useState('');
  const [bad, setBad] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statement, setStatement] = useState<{ file: File; account: BankAccountOption } | null>(null);
  const { bank } = memory;
  const refused = (e: Err): void => setError(refusalText(t, e, { own: 'firstrun.guided.bank.error', known: new Set(['needs_ledger_account', 'bank_account_not_empty']), keys: { duplicate_iban: ibanTaken(e) }, fallback: 'firstrun.error.generic', fallbackParams: { code: e.error } }));

  /** Register the account on the one the step «Bankkonto» of Einrichten proposes (1020, else the next free one). */
  const register = async (value: string): Promise<BankAccountOption | null> => {
    const plan = await client.call('setup_status', { workspaceId, show: 'all' });
    const steps = isErr(plan.body) ? [] : ((plan.body as { steps?: { id: string; values?: Record<string, string> }[] }).steps ?? []);
    const ledgerAccountId = steps.find((s) => s.id === 'Z1')?.values?.ledgerAccountId;
    if (ledgerAccountId === undefined) {
      setError(t('firstrun.guided.bank.error.needs_ledger_account'));
      return null;
    }
    const compact = value.replace(/\s+/g, '').toUpperCase();
    const { body } = await client.call('create_bank_account', { workspaceId, name: t('firstrun.guided.bank.name'), iban: compact, currency: 'CHF', ledgerAccountId, idempotencyKey: newKey('bank') });
    if (isErr(body)) {
      refused(body);
      return null;
    }
    const id = String((body as { bankAccountId?: unknown }).bankAccountId);
    onMemory((m) => ({ ...m, bank: { bankAccountId: id, iban: compact, lines: null } }));
    return { id, name: t('firstrun.guided.bank.name'), iban: compact, currency: 'CHF', ledgerAccountId };
  };

  const add = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!ibanHolds(iban)) {
      setBad(true);
      return;
    }
    setBusy(true);
    setError(null);
    if ((await register(iban)) !== null) setIban('');
    setBusy(false);
  };

  const readStatement = async (file: File): Promise<void> => {
    setError(null);
    // Without its comments: what stands in one is no account.
    const text = (await file.text()).replace(/<!--[\s\S]*?-->/g, '');
    // Only what the statement says of ITS account counts: an IBAN further down is a customer's or a supplier's.
    const acct = /<(?:\w+:)?Acct>([\s\S]*?)<\/(?:\w+:)?Acct>/.exec(text)?.[1] ?? '';
    const own = ibanOfCamt(`<Acct>${acct}`);
    if (own === null) {
      setError(t('firstrun.guided.bank.error.iban_first'));
      return;
    }
    // The account made here is one in francs; another currency needs its own ledger account, chosen on «Einrichten».
    const currency = /<(?:\w+:)?Ccy>([A-Z]{3})</.exec(acct)?.[1] ?? /<(?:\w+:)?Amt\s[^>]*Ccy=["']([A-Z]{3})["']/.exec(text)?.[1] ?? 'CHF';
    if (currency !== 'CHF') {
      setError(t('firstrun.guided.bank.error.other_currency', { currency }));
      return;
    }
    setBusy(true);
    const account = await register(own);
    setBusy(false);
    if (account !== null) setStatement({ file, account });
  };

  const remove = async (): Promise<void> => {
    if (bank === null) return;
    const { body } = await client.call('archive_bank_account', { workspaceId, bankAccountId: bank.bankAccountId, onlyIfEmpty: true, idempotencyKey: newKey('bank-off') });
    if (isErr(body)) refused(body);
    else onMemory((m) => ({ ...m, bank: null }));
  };

  return (
    <>
      <h2 className="firstrun-step-title">{t('firstrun.guided.bank.title')}</h2>
      <div className="firstrun-rows">
        {bank !== null ? (
          <ul className="firstrun-files">
            <li className="firstrun-file">
              <BankGlyph size={16} />
              <span className="firstrun-file-text">
                <span className="firstrun-file-name firstrun-file-name--iban">{formatIban(bank.iban)}</span>
                {bank.lines !== null && <span className="firstrun-file-fact">{t(`firstrun.guided.bank.lines.${bank.lines === 1 ? 'one' : 'other'}`, { count: bank.lines })}</span>}
              </span>
              {/* Off only while nothing hangs on it, which the engine asks; else it is archived on Bankkonten. */}
              {bank.lines === null && <IconButton quiet={false} icon="close" small name={t('firstrun.guided.bank.remove')} context={formatIban(bank.iban)} onClick={() => void remove()} />}
            </li>
          </ul>
        ) : (
          <>
            <form onSubmit={(e) => void add(e)}>
              <div className={`firstrun-combo firstrun-combo--iban${bad ? ' firstrun-combo--bad' : ''}`}>
                <input
                  type="text"
                  className="firstrun-combo-input"
                  value={iban}
                  onChange={(e) => {
                    setIban(e.target.value);
                    setBad(false);
                  }}
                  placeholder="IBAN"
                  aria-label="IBAN"
                  aria-invalid={bad || undefined}
                  aria-describedby={bad ? 'firstrun-iban-bad' : undefined}
                  autoComplete="off"
                  spellCheck={false}
                />
                <button type="submit" className="btn btn--primary firstrun-ink" disabled={busy || iban.trim() === ''}>
                  {t('firstrun.guided.bank.add')}
                </button>
              </div>
              {bad && (
                <p id="firstrun-iban-bad" className="field-error" role="alert">
                  {t('firstrun.guided.bank.bad')}
                </p>
              )}
            </form>
            <FileDrop accept={BANK_FILES} disabled={busy} label={t('firstrun.guided.bank.choose')} prompt={t('firstrun.guided.bank.statement')} hint="camt.053, MT940, CSV" onFiles={(files) => files[0] !== undefined && void readStatement(files[0])} />
            <button type="button" className="firstrun-row" onClick={() => onLeave('/bank-accounts')}>
              <BankGlyph size={16} />
              <span className="firstrun-row-name">{t('firstrun.guided.bank.direct')}</span>
              <span className="firstrun-row-fact">{t('firstrun.guided.bank.direct_how')}</span>
              <ChevronRightGlyph size={16} />
            </button>
          </>
        )}
      </div>
      {error !== null && <ErrorBanner message={error} />}
      <Foot busy={busy} canNext={bank !== null} onBack={() => onGo('data')} onLater={() => onGo('done')} onNext={() => onGo('done')} />
      {statement !== null && (
        <ImportDialog
          open
          workspaceId={workspaceId}
          accounts={[statement.account]}
          initialFile={statement.file}
          preferredAccountId={statement.account.id}
          onClose={() => setStatement(null)}
          onImported={(result) => {
            setStatement(null);
            onMemory((m) => (m.bank === null ? m : { ...m, bank: { ...m.bank, lines: result.txnCount } }));
          }}
        />
      )}
    </>
  );
}

// --- Fertig -------------------------------------------------------------------------------------------------------

function DoneStep({ companyName, kindName, programs, memory, agent, onGo, onLeave }: GuidedStepsProps) {
  const { t } = useI18n();
  const { brought, bank, like } = memory;
  const reads = programs.find((p) => p.id === brought.program)?.dataClasses ?? [];
  const whole = dataWhole(brought, reads);
  const readFiles = brought.files.filter((f) => f.problem === null);
  const needs = NEEDS.filter((n) => reads.includes(n));
  const from = programs.find((p) => p.id === brought.program)?.label ?? t('firstrun.guided.done.other_program');
  const files =
    needs.length > 0 && brought.source === 'program' && readFiles.every((f) => needs.some((n) => f.dataClasses.includes(n)))
      ? t('firstrun.guided.done.files_of', { have: needs.filter((n) => readFiles.some((f) => f.dataClasses.includes(n))).length, need: needs.length })
      : t(readFiles.length === 1 ? 'firstrun.guided.done.file_one' : 'firstrun.guided.done.files', { count: readFiles.length });
  const data =
    brought.source === 'none'
      ? t('firstrun.guided.done.nothing')
      : brought.source === 'like' && like !== null
        ? t('firstrun.guided.data.like', { name: like.name })
        : brought.source === 'program'
          ? `${t('firstrun.guided.done.from', { program: from })}: ${files}`
          : brought.source === 'files'
            ? files
            : t('firstrun.guided.done.later');
  /** Files that wait: the next click opens the Datenübernahme with them, so nobody hands them over twice. */
  const waiting = brought.source === 'program' || brought.source === 'files' ? readFiles.map((f) => ({ fileId: f.fileId, filename: f.filename })) : [];
  const line = (done: boolean, glyph: ReactNode, name: string, fact: string, act?: ReactNode): ReactNode => (
    <li className="firstrun-file">
      {done ? <DoneCheckGlyph size={16} /> : glyph}
      <span className="firstrun-file-need">{name}</span>
      <span className={`firstrun-file-fact${done ? '' : ' firstrun-file-fact--missing'}`}>{fact}</span>
      {act}
    </li>
  );
  return (
    <>
      <ul className="firstrun-files firstrun-files--done">
        {line(true, null, t('firstrun.guided.step.company'), kindName === null ? companyName : `${companyName} · ${kindName}`)}
        {line(
          whole,
          <FileGlyph size={16} />,
          t('firstrun.guided.step.data'),
          data,
          waiting.length > 0 ? <IconButton icon="open" small name={t('firstrun.guided.done.open_move')} context={waiting.map((f) => f.filename).join(', ')} onClick={() => onLeave('/migration', { files: waiting })} /> : undefined,
        )}
        {line(bank !== null, <BankGlyph size={16} />, t('firstrun.guided.step.bank'), bank === null ? t('firstrun.guided.done.later') : formatIban(bank.iban))}
        {line(agent !== null, <AgentMarkGlyph size={16} />, t('firstrun.guided.done.agent'), agent === null ? t('firstrun.agent.none') : t('firstrun.agent.on', { name: agent.client ?? t('firstrun.agent.anyName') }))}
      </ul>
      <div className="firstrun-steps-foot">
        <button type="button" className="btn btn--ghost" onClick={() => onGo('bank')}>
          {t('firstrun.guided.back')}
        </button>
        <span className="firstrun-steps-gap" />
        <button type="button" className="btn btn--secondary" onClick={() => onLeave('/einrichten')}>
          {t('firstrun.guided.done.setup')}
        </button>
        <button type="button" className="btn btn--primary firstrun-ink" onClick={() => onLeave(NAV_ITEMS[0]?.path ?? '/')}>
          {t('firstrun.existing.overview')}
        </button>
      </div>
    </>
  );
}
