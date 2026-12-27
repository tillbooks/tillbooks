/**
 * THE AGENT AT THE EDGE (owner's picks of 24.12.2026, round 2412-3). One panel for every page: it docks at the right edge of the
 * frame and the page moves beside it; under 1200 px it lies over the edge, on a phone it is a full sheet (`agent.css`).
 *
 *  - ONE LINE ON TOP says what it sees: the page, the opened record, the marked rows. A cross takes the record or the rows away.
 *  - The page's HELP and its marked TERMS are questions here (`useExplain`): TILL answers them with the guidance entry, at once.
 *    Every (i) and (?) a page writes itself stays on the page.
 *  - What TILL can work out about the record is a question too (`useAgentSource`).
 *  - A question in the person's OWN WORDS goes to their agent app with what the line on top names, or waits while no agent is
 *    connected (the pick of 23.12.2026). The answer does not come back into the panel yet.
 *
 * It reads nothing of the book itself: see `store.tsx`, «Rights».
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { conceptContent } from '../../components/ConceptTerm';
import { IconButton } from '../../components/IconButton';
import { ChevronRightGlyph, VOCABULARY } from '../../components/icons';
import { ErrorBanner } from '../../components/states';
import { useI18n } from '../../i18n';
import { UNREADABLE_ANSWER, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { conceptByKey } from '../../lib/guidance';
import { usePref } from '../../lib/prefs';
import '../../components/workspace/workspace.css';
import { hears, plain } from './find';
import { useAgentStore, type AgentAnswer, type AgentSource, type AnswerRow, type Explanation } from './store';
import { agentAppAddress, connectedAgent, openOrCopy } from './agentApp';
import './agent.css';

const AgentGlyph = VOCABULARY.agent.glyph;
/** How many suggestions stand before anything was asked, and after. */
const CHIPS = 3;
/** On a page that only explains itself, as picked there (its `all: 6`). */
const CHIPS_EXPLAIN = 6;
const CHIPS_AFTER = 2;
const HITS = 4;
const TURNS = 4;

/**
 * What keeps together: a figure below zero with its unit (S11, in red; the minus of a sum stands apart from its number and is none),
 * and a number with hyphens (BE-2026-0001). Read word by word, so a long text takes no longer than its length.
 */
function inked(text: string): ReactNode[] {
  const parts = text.split(/(\s)/);
  const out: ReactNode[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    let word = parts[i]!;
    const minus = word.search(/−\d/);
    const from = minus >= 0 ? minus : /-[^-]*\d/.test(word) && !word.startsWith('-') ? 0 : -1;
    if (from < 0) {
      out.push(word);
      continue;
    }
    // A figure takes its unit along: they are joined by a space that never breaks.
    if (minus >= 0 && parts[i + 1] === '\u00a0' && (parts[i + 2] ?? '') !== '') {
      word += `\u00a0${parts[i + 2]}`;
      i += 2;
    }
    let to = word.length;
    while (to > from + 1 && '.,:;'.includes(word[to - 1]!)) to -= 1;
    out.push(word.slice(0, from), <span key={i} className={`iask-whole${minus >= 0 ? ' iask-below' : ''}`}>{word.slice(from, to)}</span>, word.slice(to));
  }
  return out;
}

/** One thing that can be asked: an explanation of the page, or a question the record's source answers. */
type Ask = { id: string; label: string; heard: string } & ({ from: 'page'; explains: Explanation[] } | { from: 'source' });

type Turn = { key: number; question: string } & (
  | { kind: 'explain'; id: string; explains: Explanation[] }
  | { kind: 'source'; id: string; /** The opened row it is about, and the page's answer for that row: asked again, it is still about it. */ row?: string; by?: AgentSource['answer']; input?: Readonly<Record<string, unknown>>; got: { at: 'wait' } | { at: 'ok'; answer: Extract<AgentAnswer, { ok: true }> } | { at: 'error'; error: Err } }
  | { kind: 'free'; /** What went to the agent: the words and what the line on top named then. */ text: string; state: 'waits' | 'opened' | 'copied' | 'no_copy'; copied: boolean }
);

const paragraphs = (body: string): string[] =>
  body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

function Explained({ explains, onTerm }: { explains: Explanation[]; onTerm: (key: string) => void }) {
  const { t } = useI18n();
  return (
    <div className="iask-answer">
      {explains.map((e, at) => (
        <div key={at} className="iask-said">
          {typeof e.body === 'string' ? paragraphs(e.body).map((p, i) => <p key={i}>{p}</p>) : <div>{e.body}</div>}
          {e.example === undefined ? null : <pre className="iask-example">{e.example}</pre>}
          {e.articles === undefined || e.articles.length === 0 ? null : (
            <ul className="iask-articles" aria-label={t('help.articles')}>
              {e.articles.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          )}
          {e.seeAlso === undefined || e.seeAlso.length === 0 ? null : (
            <ul className="iask-chips" aria-label={t('help.seeAlso')}>
              {e.seeAlso.map((ref) => (
                <li key={ref.key}>
                  <button type="button" className="iask-chip" onClick={() => onTerm(ref.key)}>
                    {ref.term}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {e.learnMore === undefined ? null : (
            <p>
              <a className="link-inline" href={e.learnMore.href} target="_blank" rel="noreferrer noopener">
                {e.learnMore.label}
              </a>
              <span className="iask-fig__note"> {t('help.leavesDevice')}</span>
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

/** A row of an answer, as on the picked page: one that names a record is a link as a whole, its figure underlined. */
function Row({ to, through, className, children }: { to: string | undefined; through: (go: () => void) => () => void; className: string; children: ReactNode }) {
  return to === undefined ? (
    <div className={className}>{children}</div>
  ) : (
    <Link className={`${className} is-go`} to={to} onClick={through(() => undefined)}>
      {children}
    </Link>
  );
}

function Figures({ rows, node, door, through }: { rows: AnswerRow[]; node?: ReactNode; door: { label: string; go: () => void } | undefined; through: (go: () => void) => () => void }) {
  return (
    <div className="iask-answer">
      {rows.map((r, at) =>
        r.heading === true ? (
          <p key={at} className="iask-head">
            {r.label}
          </p>
        ) : (
          <Row key={at} to={r.to} through={through} className={`iask-fig${r.value === undefined ? ' is-alone' : ''}${r.total === true ? ' is-total' : ''}`}>
            <span className="iask-fig__label">
              {inked(r.label)}
              {r.note === undefined ? null : <small className="iask-fig__note">{inked(r.note)}</small>}
            </span>
            {r.value === undefined ? null : <span className="iask-fig__value">{inked(r.value)}</span>}
          </Row>
        ),
      )}
      {node === undefined || node === null ? null : <div className="iask-card">{node}</div>}
      {door === undefined ? null : (
        <p>
          <button type="button" className="iask-door" onClick={through(door.go)}>
            {door.label}
            <ChevronRightGlyph size={16} aria-hidden="true" />
          </button>
        </p>
      )}
    </div>
  );
}

/** The frame mounts it once, after the page. It draws nothing while closed. */
export function AgentDock() {
  const store = useAgentStore();
  // The frame mounts another one for another company: a question still waiting is not taken there.
  useEffect(
    () => () => {
      if (store !== null) store.asked = null;
    },
    [store],
  );
  if (store === null || !store.open) return null;
  return <Panel />;
}

function Panel() {
  const store = useAgentStore()!;
  const { t, locale } = useI18n();
  const client = useClient();
  const [app] = usePref<string>('agent.panel_app');
  const [readsSentences] = usePref<boolean>('agent.read_sentences');
  const [typed, setTyped] = useState('');
  const [talk, setTalk] = useState<Turn[]>([]);
  const [ever, setEver] = useState<ReadonlySet<string>>(new Set());
  const [off, setOff] = useState<{ record?: string; marks?: string }>({});
  const [agent, setAgent] = useState<{ client: string | null } | null>(null);
  const connected = agent !== null;
  const n = useRef(0);
  const body = useRef<HTMLDivElement | null>(null);
  const field = useRef<HTMLInputElement | null>(null);

  const page = store.page();
  const recordNow = store.sees('record');
  const marksNow = store.sees('marks');
  // What was taken away stays away until it is another record, or other rows.
  const recordNowIs = store.recordIs() ?? store.rowIs();
  const record = recordNow !== null && off.record !== recordNowIs ? recordNow : null;
  const marks = marksNow !== null && off.marks !== marksNow ? marksNow : null;
  // An opened row or figure is only seen: the page's own questions and answers stay whatever is opened or taken away.
  const ownRecord = store.ownRecord();
  const source = record === null && ownRecord !== null ? null : store.source();

  // Figures belong to the record they were asked about: at another record they go, the handedTexts and own questions stay.
  const recordIs = store.recordIs();
  const of = useRef(recordIs);
  useEffect(() => {
    if (of.current === recordIs) return;
    of.current = recordIs;
    setTalk((was) => was.filter((x) => x.kind !== 'source'));
  }, [recordIs]);
  // So does what was asked about the opened row: it stands until ANOTHER row is open.
  const rowIs = store.rowIs();
  const other = (x: Turn) => x.kind === 'source' && x.row !== undefined && rowIs !== null && x.row !== rowIs;
  useEffect(() => {
    if (rowIs !== null) setTalk((was) => (was.some((x) => x.kind === 'source' && x.row !== undefined && x.row !== rowIs) ? was.filter((x) => !(x.kind === 'source' && x.row !== undefined && x.row !== rowIs)) : was));
  }, [rowIs]);

  // Whether an agent speaks to this TILL: asked when the panel opens and when the person comes back to the window.
  useEffect(() => {
    let live = true;
    const look = () => {
      void client.call('delivery_status', {}).then(({ body: answer }) => {
        if (live) setAgent(connectedAgent(answer));
      });
    };
    look();
    window.addEventListener('focus', look);
    return () => {
      live = false;
      window.removeEventListener('focus', look);
    };
  }, [client]);

  // The focus goes into the field; Escape closes, unless something lies over the panel and hears it first.
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    field.current?.focus({ preventScroll: true });
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role=listbox], [role=dialog], [role=menu]') !== null) return;
      const at = e.target instanceof HTMLElement ? e.target : null;
      const inPanel = at?.closest('.agent-dock') != null;
      // Escape in a field of the PAGE belongs to that field (it leaves an edit there), never to the panel beside it.
      if (!inPanel && at !== null && (at.matches('input, textarea, select') || at.isContentEditable)) return;
      e.preventDefault();
      // First Escape empties the question, the second closes.
      if (field.current !== null && field.current.value !== '') return setTyped('');
      store.setOpen(false);
    };
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
      const from = opener.current;
      window.requestAnimationFrame(() => {
        // Only when the focus fell out with the panel: a page panel that took its place keeps the focus it set.
        const now = document.activeElement;
        if (from?.isConnected === true && (now === null || now === document.body)) from.focus({ preventScroll: true });
      });
    };
  }, [store]);

  const asks = useMemo<Ask[]>(() => {
    const list: Ask[] = [];
    // What is about the opened row goes with its cross, as on the picked page.
    for (const q of (source?.questions ?? []).filter((x) => x.ofRow !== true || record !== null)) list.push({ id: `s:${q.id}`, label: q.label, heard: q.heard ?? '', from: 'source' });
    const named = new Map<string, Explanation[]>();
    for (const e of store.handedTexts.values()) named.set(e.question, [...(named.get(e.question) ?? []), e]);
    // As on the picked page: what the page is, then its explanations, then its words.
    const rank = (all: Explanation[]) => Math.min(...all.map((e) => e.rank ?? (e.kind === 'page' ? 1 : 3)));
    const sorted = [...named.entries()].sort((a, b) => rank(a[1]) - rank(b[1]));
    // The same words under two marks are said once.
    const once = (all: Explanation[]) => all.filter((e, i) => typeof e.body !== 'string' || all.findIndex((x) => x.body === e.body) === i);
    for (const [question, explains] of sorted) list.push({ id: `e:${question}`, label: question, heard: '', from: 'page', explains: once(explains) });
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, record, store, store.snapshot(), t]);

  const put = useCallback((asked_: Turn) => {
    const from = store.source();
    const about = asked_.kind === 'source' && from?.questions.find((q) => q.id === asked_.id)?.ofRow === true ? store.rowIs() : null;
    const turn: Turn = asked_.kind === 'source' && from !== null && about !== null ? { ...asked_, row: about, by: from.answer } : asked_;
    // As on the picked page (its `say`): the newest stands on top, above the suggestions.
    setTalk((was) => [turn, ...was.filter((x) => x.question !== turn.question)].slice(0, TURNS));
    setEver((was) => new Set([...was, turn.question]));
    setTyped('');
    if (body.current !== null) body.current.scrollTop = 0;
  }, [store]);

  const answer = useCallback(
    (key: number, id: string, input?: Readonly<Record<string, unknown>>, kept?: AgentSource['answer']) => {
      // The page's newest word at the moment of the question, never the one of the last draw.
      const by = kept ?? store.source()?.answer;
      if (by === undefined) return;
      const got = (g: Extract<Turn, { kind: 'source' }>['got']) => setTalk((was) => was.map((x) => (x.key === key && x.kind === 'source' ? { ...x, got: g } : x)));
      got({ at: 'wait' });
      // A read that throws is an answer too: the error with its way to ask again, never a question that waits for good.
      void Promise.resolve()
        .then(() => (input === undefined ? by(id) : by(id, input)))
        .then(
          (a) => got(a.ok ? { at: 'ok', answer: a } : { at: 'error', error: a.error }),
          () => got({ at: 'error', error: UNREADABLE_ANSWER }),
        );
    },
    [store],
  );

  const ask = (a: Ask) => {
    const key = (n.current += 1);
    if (a.from === 'page') return put({ key, question: a.label, kind: 'explain', id: a.id, explains: a.explains });
    const id = a.id.slice(2);
    put({ key, question: a.label, kind: 'source', id, got: { at: 'wait' } });
    answer(key, id);
  };

  // A question the page asked through a door: answered here once its source stands, under the door's words or the question's own.
  const pageAsked = store.asked;
  const here = store.here();
  useEffect(() => {
    if (pageAsked === null) return;
    // Asked on another record, or another page: it is not answered here.
    if (pageAsked.at !== here) {
      store.asked = null;
      return;
    }
    if (source === null) return;
    store.asked = null;
    const label = pageAsked.words ?? source.questions.find((q) => q.id === pageAsked.id)?.label ?? '';
    if (label === '') return;
    const key = (n.current += 1);
    put({ key, question: label, kind: 'source', id: pageAsked.id, ...(pageAsked.input === undefined ? {} : { input: pageAsked.input }), got: { at: 'wait' } });
    answer(key, pageAsked.id, pageAsked.input);
  }, [pageAsked, here, source, store, put, answer]);

  const askTerm = (conceptKey: string) => {
    const entry = conceptByKey(conceptKey);
    if (entry === undefined) return;
    const c = conceptContent(entry, locale, t, () => undefined);
    const question = t('agentPanel.q.term', { term: c.title });
    put({ key: (n.current += 1), question, kind: 'explain', id: `c:${conceptKey}`, explains: [{ kind: 'term', question, body: c.body, ...(c.articles === undefined ? {} : { articles: c.articles }), ...(c.seeAlso === undefined ? {} : { seeAlso: c.seeAlso }), ...(c.learnMore === undefined ? {} : { learnMore: c.learnMore }) }] });
  };

  /** What goes to the agent app: the question, then what the line on top names. Names only; the agent reads through its own seat. */
  const handed = (question: string): string =>
    [question, '', ...(page === null ? [] : [t('agentPanel.hand.page', { page })]), ...(record === null ? [] : [t('agentPanel.hand.record', { record })]), ...(marks === null ? [] : [t('agentPanel.hand.marks', { marks })])].join('\n').trim();

  const copy = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  /** Hand the question over, by the way the person set. Answers the state the turn is in afterwards. */
  const hand = async (text: string): Promise<Extract<Turn, { kind: 'free' }>['state']> => {
    if (app !== 'copy' && agent === null) return 'waits';
    return openOrCopy(agentAppAddress(app, text, agent?.client ?? null), text);
  };

  const free = (question: string) => {
    const key = (n.current += 1);
    // What it was asked about stays with it, also when another record stands on the page later.
    const text = handed(question);
    put({ key, question, kind: 'free', text, state: 'waits', copied: false });
    void hand(text).then((state) => setTalk((was) => was.map((x) => (x.key === key && x.kind === 'free' ? { ...x, state } : x))));
  };
  const change = (key: number, with_: Partial<Extract<Turn, { kind: 'free' }>>) => setTalk((was) => was.map((x) => (x.key === key && x.kind === 'free' ? { ...x, ...with_ } : x)));
  const drop = (key: number) => setTalk((was) => was.filter((x) => x.key !== key));

  const searching = typed.trim() !== '';
  const hits = searching ? asks.filter((a) => hears(typed, `${a.label} ${a.heard}`)).slice(0, HITS) : [];
  // An explanation that names this record is said as the page says it NOW; where the page says it no more, it goes.
  const shown = talk.flatMap((x): Turn[] => {
    if (other(x)) return [];
    if (x.kind !== 'explain' || !x.explains.some((e) => e.ofNow === true)) return [x];
    const now = asks.find((a) => a.from === 'page' && a.label === x.question);
    return now?.from === 'page' ? [{ ...x, explains: now.explains }] : [];
  });
  const asked = new Set(shown.map((x) => x.question));
  const suggested = [...(source?.suggested ?? []).flatMap((id) => asks.filter((a) => a.id === `s:${id}`)), ...asks.filter((a) => a.from === 'page')];
  // What was not asked yet comes first, so a page with many explanations offers every one of them in turn.
  const open_ = suggested.filter((a) => !asked.has(a.label)).sort((a, b) => Number(ever.has(a.label)) - Number(ever.has(b.label)));
  const most = shown.length === 0 ? (source === null ? CHIPS_EXPLAIN : CHIPS) : CHIPS_AFTER;
  const chips = open_.slice(0, most);

  // On a phone the panel lies over the page a door leads to.
  const through = (go: () => void) => () => {
    go();
    if (window.matchMedia?.('(max-width: 767px)').matches === true) store.setOpen(false);
  };

  const chip = (label: string, kind?: 'record' | 'marks'): ReactNode => (
    <li key={kind ?? 'page'} className="agent-dock__seen">
      <span className="wsp-cut">{label}</span>
      {kind === undefined ? null : (
        <IconButton icon="close" small className="agent-dock__drop" size={16} name={t('agentPanel.drop', { what: label })} context="" onClick={() => setOff((was) => ({ ...was, [kind]: kind === 'record' ? (recordNowIs ?? label) : label }))} />
      )}
    </li>
  );

  return (
    <aside className="agent-dock" aria-label={t('agentPanel.title')}>
      <header className="wsp-panel__head">
        <span className="wsp-panel__icon" aria-hidden="true">
          <AgentGlyph size={16} />
        </span>
        <h2 className="wsp-panel__title">{t('agentPanel.title')}</h2>
        <IconButton icon="close" small className="wsp-panel__close" name={t('arrange.close')} context={t('agentPanel.title')} placement="bottom" onClick={() => store.setOpen(false)} />
      </header>
      {page === null && record === null && marks === null ? null : (
        <ul className="agent-dock__sees" aria-label={t('agentPanel.sees')}>
          {page === null ? null : chip(page)}
          {record === null ? null : chip(record, 'record')}
          {marks === null ? null : chip(marks, 'marks')}
        </ul>
      )}
      <form
        role="search"
        className="wsp-search agent-dock__ask"
        onSubmit={(e) => {
          e.preventDefault();
          if (!searching) return;
          // Enter sends the typed words (the pick). Only a question typed out word for word is the known one.
          const known = asks.find((a) => plain(a.label) === plain(typed));
          if (known !== undefined) return ask(known);
          // A sentence the page understands to the last word is answered here too (`agent.read_sentences`); the rest goes to the agent.
          const read = readsSentences ? (source?.read?.(typed.trim()) ?? null) : null;
          if (read === null) return free(typed.trim());
          const key = (n.current += 1);
          put({ key, question: typed.trim(), kind: 'source', id: read.id, ...(read.input === undefined ? {} : { input: read.input }), got: { at: 'wait' } });
          answer(key, read.id, read.input);
        }}
      >
        <input ref={field} type="text" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={t('agentPanel.ask')} placeholder={t('agentPanel.ask')} autoComplete="off" maxLength={500} />
        {/* As picked: the arrow at the right of the field sends what Enter sends. */}
        <IconButton icon="send" small quiet type="submit" className="agent-dock__send" name={t('agentPanel.send')} context="" disabled={!searching} />
      </form>
      <div className="wsp-panel__body agent-dock__body" ref={body}>
        {!searching ? null : (
          <ul className="iask-list" aria-label={t('agentPanel.asked')}>
            {hits.map((a) => (
              <li key={a.id}>
                <button type="button" className="iask-row" onClick={() => ask(a)}>
                  <ChevronRightGlyph size={16} aria-hidden="true" />
                  <span>{a.label}</span>
                </button>
              </li>
            ))}
            <li>
              <button type="button" className="iask-row" onClick={() => free(typed.trim())}>
                <AgentGlyph size={16} aria-hidden="true" />
                <span>{t('agentPanel.askAgent')}</span>
              </button>
            </li>
          </ul>
        )}
        {/* As on the picked page: while one types, the finds stand alone. */}
        <ol className="iask-talk" aria-label={t('agentPanel.talk')} aria-live="polite" hidden={searching}>
          {shown.map((x) => (
            <li key={x.key}>
              <p className="iask-me">{x.question}</p>
              {x.kind === 'explain' ? <Explained explains={x.explains} onTerm={askTerm} /> : null}
              {x.kind === 'source' && x.got.at === 'wait' ? <p className="iask-dim">{t('agentPanel.wait')}</p> : null}
              {x.kind === 'source' && x.got.at === 'error' ? <ErrorBanner error={x.got.error} onRetry={() => answer(x.key, x.id, x.input, x.by)} context="read" /> : null}
              {x.kind === 'source' && x.got.at === 'ok' ? <Figures rows={x.got.answer.rows} node={x.got.answer.node} door={x.got.answer.door?.() ?? undefined} through={through} /> : null}
              {x.kind !== 'free' ? null : (
                <>
                  <p className="iask-dim" role="status">
                    {t(x.state === 'opened' ? 'agentPanel.opened' : x.state === 'copied' ? 'agentPanel.copiedOnly' : x.state === 'no_copy' ? 'agentPanel.noCopy' : 'agentPanel.waits')}
                  </p>
                  <p className="agent-dock__acts">
                    {x.state === 'waits' ? (
                      <Link className="btn btn--secondary" to="/agent" onClick={through(() => undefined)}>
                        {t('agentPanel.connect')}
                      </Link>
                    ) : null}
                    {x.state === 'opened' || x.state === 'no_copy' ? (
                      <button type="button" className="btn btn--secondary" onClick={() => void copy(x.text).then((ok) => change(x.key, ok ? { copied: true } : { state: 'no_copy' }))}>
                        {t(x.copied ? 'agentPanel.copied' : 'agentPanel.copy')}
                      </button>
                    ) : null}
                    <button type="button" className="btn btn--ghost" onClick={() => drop(x.key)}>
                      {t('agentPanel.discard')}
                    </button>
                  </p>
                </>
              )}
            </li>
          ))}
        </ol>
        {searching || chips.length === 0 ? null : (
          <ul className="iask-chips agent-dock__chips" aria-label={t('agentPanel.asked')}>
            {chips.map((a) => (
              <li key={a.id}>
                <button type="button" className="iask-chip" onClick={() => ask(a)}>
                  {a.label}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {connected || talk.some((x) => x.kind === 'free') ? null : <p className="agent-dock__foot">{t('agentPanel.noAgent')}</p>}
    </aside>
  );
}
