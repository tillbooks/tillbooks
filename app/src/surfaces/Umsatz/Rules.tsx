/**
 * D203, the Regeln tab: what decides where each event goes. It IS a settings page (the owner, 22.12.2026): the rows,
 * groups, control column, reset, Änderungen and toast of Einstellungen (`SettingsParts`, `SettingRow`), under a tab.
 *
 *  - BUCHUNGSVORLAGEN, a row per source with its clearing account; the row opens the A43 editor below itself
 *    (`BankAccounts/SettlementTemplateEditor`, reused), where every pick is stored at once (D315). The last row leads to
 *    the page that connects a source.
 *  - THE SETTINGS behind the page, the registry's own rows with the names they carry in Einstellungen.
 *  - THE BOARD EVERYONE STARTS WITH (`turnover_start_set`): the drafted one, this person's as it stands, or one set
 *    before. The ones before stay in the list.
 *  - THE BANK RULES that book a payout against a clearing account (`list_bank_standards`): read here, edited in
 *    the bank inbox's rules sheet (the banking code owns the rule editor).
 *
 * A block the person may not read says so; a failed read offers the retry; the skeleton stands while it loads.
 */
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';

import { formatDate, useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCapabilities } from '../../lib/capabilities';
import { usePref } from '../../lib/prefs';
import { useSettingsCatalog, type Locale } from '../../lib/settings-index';
import { ErrorBanner, Skeleton, refusalText } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { ChevronDownGlyph } from '../../components/icons';
import { Select } from '../../components/Select';
import { SettingColumns, SettingGroup, SettingRow, type ColumnGroup } from '../../components/SettingRow';
import { Tooltip, TooltipPortalContext } from '../../components/Tooltip';
import { SettlementTemplateEditor, TEMPLATE_REFUSALS } from '../BankAccounts/SettlementTemplateEditor';
import { PageRow, Row, useSettingWrites } from '../Settings/SettingsParts';
import { capital } from './Offen';
import { SourceStatements } from './SourceStatements';
import type { Questions } from './questions';
import '../Settings/Settings.css';

/** The settings this tab shows, by group, in the order a person meets them. */
export const UMSATZ_SETTINGS = {
  settlements: ['settlement.same_event_again', 'settlement.pull_mode', 'settlement.test_events', 'settlement.test_fees', 'settlement.agent_sees_email'],
  view: ['settlement.review_period'],
} as const;

/** `turnover_board_get` on the board everyone starts with. */
interface Start {
  current: string;
  choices: { id: string; at: string }[];
}

/** The day and the minute a start was set, as this computer's clock says it. */
export function startWords(at: string): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${formatDate(`${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`)}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}

interface SourceRef {
  system: string;
  processor: string;
}

/** A source with the clearing account its template books against, once it has one. */
interface Source extends SourceRef {
  clearing: string | null;
}

interface BankRule {
  id: string;
  label: string | null;
  counterpartyLabel: string | null;
  viaAccountNumber?: string | null;
  legs: { accountNumber: string; accountName?: string }[];
  accountNumber?: string | null;
}

const START = 'turnover.start';
const DRAFTED = 'till';

/** The sources a template or a feed names, one each (matched case-insensitively, as the engine does). */
export function sourcesOf(templates: SourceRef[], feeds: SourceRef[]): SourceRef[] {
  const seen = new Map<string, SourceRef>();
  for (const s of [...templates, ...feeds]) {
    const k = `${s.system.toLowerCase()}|${s.processor.toLowerCase()}`;
    if (!seen.has(k)) seen.set(k, s);
  }
  return [...seen.values()];
}

/** The bank rules whose route touches a clearing account (the payout booking, 1020 against 1095). */
export function payoutRulesOf(rules: BankRule[], clearing: readonly string[]): BankRule[] {
  const set = new Set(clearing);
  return rules.filter((r) => set.has(r.accountNumber ?? '') || set.has(r.viaAccountNumber ?? '') || r.legs.some((l) => set.has(l.accountNumber)));
}

const denied = (body: Parameters<typeof isErr>[0]): boolean => isErr(body) && body.error === 'permission_denied';
const keyOf = (s: SourceRef) => `${s.system}|${s.processor}`;
/** The key as part of an element id: `aria-controls` splits at a space. */
const idOf = (k: string) => encodeURIComponent(k);
/** The accounts a bank rule books on, each once. */
const routeOf = (r: BankRule): string => [...new Set([r.accountNumber, ...r.legs.map((l) => l.accountNumber)].filter((x): x is string => typeof x === 'string' && x !== ''))].join(' · ');

export function UmsatzRules({ workspaceId, clearing, questions, first, onAnswer, onChanged }: { workspaceId: string; clearing: readonly string[] | null; questions: Questions | null; /** The source whose row stands open at first («Regeln, <source>» on a question). */ first: string | null; onAnswer: (key: string, change: boolean) => void; onChanged: () => void }) {
  const { t, locale: raw } = useI18n();
  const locale = raw as Locale;
  const client = useClient();
  const { can } = useCapabilities();
  const [layout] = usePref<string>('settings.layout');
  const { catalog, error: catalogError, reload } = useSettingsCatalog(workspaceId);
  const { pending, errors, toast, setToast, write, attempted } = useSettingWrites(workspaceId, locale, onChanged);
  const id = useId();
  const [sources, setSources] = useState<Source[] | null>(null);
  const [open, setOpen] = useState<string | null>(first);
  // A stored template, by the open editor or by the way back of one closed since: the open one reads it again.
  const [templateVersion, setTemplateVersion] = useState(0);
  const [rules, setRules] = useState<BankRule[] | null>(null);
  const [start, setStart] = useState<(Start & { own: boolean }) | null>(null);
  const [startError, setStartError] = useState<Err | null>(null);
  const [failed, setFailed] = useState<Err | null>(null);
  // A block the person may not read says so, never «no source» as if it were the book's.
  const [refused, setRefused] = useState({ sources: false, rules: false });

  const load = useCallback(async () => {
    const [tpl, src, bank, board] = await Promise.all([
      client.call('get_settlement_template', { workspaceId }),
      client.call('get_settlement_source', { workspaceId }),
      client.call('list_bank_standards', { workspaceId, scope: 'bank' }),
      client.call('turnover_board_get', { workspaceId }),
    ]);
    const bad = [tpl.body, src.body, bank.body].find((b) => isErr(b) && !denied(b));
    setFailed(bad === undefined ? null : (bad as Err));
    const templates = isErr(tpl.body) ? [] : ((tpl.body as unknown as { templates?: (SourceRef & { template?: { clearingAccountNumber?: string } })[] }).templates ?? []);
    const feeds = isErr(src.body) ? [] : ((src.body as unknown as { sources?: SourceRef[] }).sources ?? []);
    const numbers = new Map(templates.map((x) => [keyOf(x), x.template?.clearingAccountNumber ?? null]));
    const list = sourcesOf(templates, feeds).map((s) => ({ ...s, clearing: numbers.get(keyOf(s)) ?? null }));
    setRefused({ sources: denied(tpl.body) || (list.length === 0 && denied(src.body)), rules: denied(bank.body) });
    setSources(list);
    if (!isErr(board.body)) {
      const b = board.body as unknown as { start?: Start; starter: boolean };
      if (b.start !== undefined) setStart({ ...b.start, own: !b.starter });
    }
    setRules(isErr(bank.body) ? [] : ((bank.body as unknown as { standards?: BankRule[] }).standards ?? []));
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);
  // A link names a source as the engine keeps it; the list may spell it with other capitals.
  useEffect(() => {
    if (first === null || sources === null) return;
    const hit = sources.find((x) => keyOf(x).toLowerCase() === first.toLowerCase());
    if (hit !== undefined && keyOf(hit) !== first) setOpen((was) => (was === first ? keyOf(hit) : was));
  }, [first, sources]);

  const startLabel = t('umsatz.rules.start.label');
  async function setStartBoard(from: string, isUndo = false) {
    setStartError(null);
    const { body } = await client.call('turnover_start_set', { workspaceId, from });
    if (isErr(body)) {
      setStartError(body);
      return;
    }
    const next = body as unknown as { start: Start; previous?: string };
    setStart((s) => ({ own: s?.own ?? false, ...next.start }));
    const { previous } = next;
    setToast({ label: startLabel, undo: isUndo || previous === undefined ? null : () => void setStartBoard(previous, true) });
    onChanged();
  }

  const quiet = (text: string) => <p className="settings-none umsatz-rules-none">{text}</p>;
  const settingRows = (keys: readonly string[]): ReactNode =>
    keys.map((key) => {
      const s = catalog?.settings.find((x) => x.key === key);
      if (s === undefined || catalog === null) return null;
      return (
        <Row
          key={key}
          setting={s}
          areas={catalog.areas}
          workspaceId={workspaceId}
          locale={locale}
          value={pending[key] ?? s.value}
          error={errors[key] ?? null}
          onChange={(next) => void write(s, next)}
          onReset={() => void write(s, null)}
          onReason={(reason) => void write(s, attempted[key] ?? null, false, reason)}
        />
      );
    });
  const mayStart = can('manage_settings');
  const startRow =
    start === null ? null : (
      <SettingRow
        label={startLabel}
        labelId={`${id}-start`}
        dataKey={START}
        changed={start.current !== DRAFTED}
        reset={mayStart && start.current !== DRAFTED ? { defaultLabel: t('umsatz.rules.start.till'), onReset: () => void setStartBoard(DRAFTED) } : undefined}
        mark={
          mayStart ? undefined : (
            <Tooltip content={t('settingsHub.lock.noRight')}>
              <span className="settings-lock" tabIndex={0} aria-label={t('settingsHub.lock.noRight')}>
                <LockGlyph size={14} />
              </span>
            </Tooltip>
          )
        }
        status={
          startError === null ? undefined : (
            <p className="status-line status-error" role="alert">
              {refusalText(t, startError, { own: 'umsatz.refusal', known: [] })}
            </p>
          )
        }
      >
        <Select
          ariaLabel={startLabel}
          value={start.current}
          disabled={!mayStart}
          options={[
            { value: DRAFTED, label: t('umsatz.rules.start.till') },
            { value: 'mine', label: t('umsatz.rules.start.mine'), disabled: !start.own, ...(start.own ? {} : { hint: t('umsatz.rules.start.none') }) },
            ...start.choices.map((c) => ({ value: c.id, label: t('umsatz.rules.start.set', { at: startWords(c.at) }) })),
          ]}
          onChange={(v) => void setStartBoard(v)}
        />
      </SettingRow>
    );

  const sourceRow = (s: Source) => {
    const k = keyOf(s);
    const name = `${capital(s.system)} · ${capital(s.processor)}`;
    const isOpen = open === k;
    return (
      <SettingRow
        key={k}
        dataKey={`source:${k}`}
        label={
          <button type="button" className="umsatz-rules-open" aria-expanded={isOpen} aria-controls={isOpen ? `${id}-${idOf(k)}` : undefined} onClick={() => setOpen(isOpen ? null : k)}>
            {name}
          </button>
        }
        status={
          isOpen ? (
            <div id={`${id}-${idOf(k)}`}>
              <SourceStatements workspaceId={workspaceId} source={s} questions={questions} onAnswer={onAnswer} onChanged={onChanged} />
              <SettlementTemplateEditor
                workspaceId={workspaceId}
                system={s.system}
                processor={s.processor}
                canPost
                live
                version={templateVersion}
                saidBeside={toast ?? undefined}
                onMoved={() => {
                  setToast(null);
                  onChanged();
                }}
                onStored={(undo) => {
                  setToast({
                    label: name,
                    undo:
                      undo === null
                        ? null
                        : () =>
                            void undo().then((refusal) => {
                              if (refusal !== null) setToast({ label: name, text: `${t('settlementTemplate.notStored')} ${refusalText(t, refusal, { own: 'settlementTemplate.refusal', known: TEMPLATE_REFUSALS })}`, undo: null });
                            }),
                  });
                  setTemplateVersion((n) => n + 1);
                  void load();
                  onChanged();
                }}
              />
            </div>
          ) : undefined
        }
      >
        {isOpen ? null : <span className="umsatz-rules-value">{s.clearing === null ? t('umsatz.rules.noTemplate') : t('umsatz.rules.clearing', { account: s.clearing })}</span>}
        <span className="settings-page-arrow umsatz-rules-arrow" aria-hidden="true">
          <ChevronDownGlyph size={16} />
        </span>
      </SettingRow>
    );
  };

  // Without the figures nobody names the clearing account, so which rules book a payout is not known either.
  const payoutRules = rules === null || clearing === null ? [] : payoutRulesOf(rules, clearing);
  const group = (key: string, title: string, rows: number, body: ReactNode): ColumnGroup => ({
    key,
    rows,
    node: (
      <SettingGroup title={title} dataKey={key}>
        {body}
      </SettingGroup>
    ),
  });
  const noRight = quiet(t('umsatz.rules.notReadable'));
  const settingsRefused = catalog === null && catalogError !== null && catalogError.error === 'permission_denied';
  const groups: ColumnGroup[] = [
    group(
      'templates',
      t('umsatz.rules.templates'),
      (sources?.length ?? 0) + 1,
      <>
        {refused.sources ? noRight : (sources ?? []).map(sourceRow)}
        <PageRow id="bank-accounts" label={t('umsatz.start.connect')} route="/bank-accounts" />
      </>,
    ),
    group('settlements', t('umsatz.rules.settlements'), 5, settingsRefused ? noRight : settingRows(UMSATZ_SETTINGS.settlements)),
    ...(settingsRefused && start === null
      ? []
      : [
          group(
            'view',
            t('umsatz.rules.view'),
            2,
            <>
              {settingRows(UMSATZ_SETTINGS.view)}
              {startRow}
            </>,
          ),
        ]),
    group(
      'payouts',
      t('umsatz.rules.payouts'),
      payoutRules.length + 1,
      <>
        {refused.rules || clearing === null
          ? noRight
          : payoutRules.map((r) => (
              <SettingRow key={r.id} label={r.label ?? r.counterpartyLabel ?? r.id} dataKey={`rule:${r.id}`}>
                <span className="umsatz-rules-value">{routeOf(r)}</span>
              </SettingRow>
            ))}
        <PageRow id="bank" label={t('umsatz.rules.bankRules')} route="/bank" />
      </>,
    ),
  ];

  const waiting = sources === null || rules === null || (catalog === null && catalogError === null);
  const error = failed ?? (settingsRefused ? null : catalogError);
  return (
    <TooltipPortalContext.Provider value={true}>
      <div className="umsatz-rules settings-topics settings-groups" data-lead="">
        {error !== null && (
          <ErrorBanner
            context="read"
            error={error}
            onRetry={() => {
              void load();
              reload();
            }}
          />
        )}
        {waiting ? <Skeleton rows={6} /> : <SettingColumns groups={groups} layout={layout} />}
        {toast !== null && (
          <div className="settings-toast" role="status">
            <span>{toast.text ?? t('settingsHub.saved', { setting: toast.label })}</span>
            {toast.undo !== null && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  const { undo } = toast;
                  setToast(null);
                  undo?.();
                }}
              >
                {t('settingsHub.undo')}
              </button>
            )}
          </div>
        )}
      </div>
    </TooltipPortalContext.Provider>
  );
}
