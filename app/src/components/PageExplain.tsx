/**
 * One fixed explanation of a page (lane file `agent-every-page.md`, step 4). With «All in the agent» it is a question of the
 * agent panel; where the panel cannot be reached from the spot (a dialog, a drawer, a first-run screen) or with the setting on
 * «on the page» it is the (i) or (?) it always was, with the same sentence.
 *
 * A page hands over a KEY, never a text: what the panel says comes from the closed list in `pageExplains.ts`.
 */
import type { ReactNode } from 'react';

import { useExplain, useMarkMoves, type Explanation } from '../app/agent/store';
import { useT } from '../i18n';
import { HelpHint } from './HelpHint';
import { IconButton } from './IconButton';
import { PAGE_EXPLAINS, questionKey, type PageExplainEntry, type PageExplainKey } from './pageExplains';

type Values = Readonly<Record<string, string | number>>;
type Translate = (key: string, params?: Record<string, string | number>) => string;

export interface SaidExplain {
  /** The sentences, one per paragraph. */
  said: string[];
  articles: string[];
  example: string | null;
}

/** An entry in the reader's words. A value the entry does not name is not said. */
export function sayExplain(of: PageExplainKey, t: Translate, values: Values = {}): SaidExplain {
  const entry: PageExplainEntry = PAGE_EXPLAINS[of];
  const params: Record<string, string | number> = {};
  for (const [place, key] of Object.entries(entry.words ?? {})) params[place] = t(key);
  for (const name of entry.values ?? []) if (values[name] !== undefined) params[name] = values[name];
  return { said: entry.body.map((key) => t(key, params)), articles: (entry.articles ?? []).map((key) => t(key)), example: entry.example === undefined ? null : t(entry.example) };
}

/** What the panel gets: the question written for the entry and its sentences. */
export function explainHanded(of: PageExplainKey, t: Translate, values?: Values): Explanation {
  const { said, articles, example } = sayExplain(of, t, values);
  const entry: PageExplainEntry = PAGE_EXPLAINS[of];
  return { kind: 'page', rank: 2, ...(entry.ask !== undefined || (entry.values ?? []).length > 0 ? { ofNow: true as const } : {}), question: t(questionKey(of)), body: said.join('\n\n'), ...(articles.length === 0 ? {} : { articles }), ...(example === null ? {} : { example }) };
}

export interface PageExplainProps {
  of: PageExplainKey;
  values?: Values;
  /** The accessible name of the (i) at the spot, where it is more than «Info». */
  name?: string;
  placement?: 'top' | 'bottom';
  size?: 'small' | 'normal';
  /** At the spot it is a (?) with this name and heading. */
  help?: { label: string; title: string };
  /** Draws the mark at the spot itself, where a page has a shape of its own for it. */
  draw?: (say: SaidExplain) => ReactNode;
  /**
   * The mark at the spot also says something of this record or this moment: it stays, and `draw` gets no sentence then. That
   * something is never handed to the agent.
   */
  keeps?: boolean;
  /** No mark at the spot, ever: a question the panel offers on this page and nothing else. */
  quiet?: boolean;
  /** It stands before «Was zeigt diese Seite?», where the picked page has it so. */
  first?: boolean;
  /** A control is described by the sentence through this id: it stays readable for a screen reader when the mark has gone. */
  describes?: string;
}

const NOTHING: SaidExplain = { said: [], articles: [], example: null };

export function PageExplain({ of, values, name, placement, size = 'small', help, draw, keeps = false, quiet = false, first = false, describes }: PageExplainProps) {
  const t = useT();
  const { moved, anchor } = useMarkMoves(true);
  useExplain(moved ? { ...explainHanded(of, t, values), ...(first ? { rank: 0 as const } : {}) } : null);
  if (moved) {
    return (
      <>
        <span ref={anchor} hidden />
        {describes === undefined ? null : (
          <span id={describes} className="visually-hidden">
            {sayExplain(of, t, values).said.join(' ')}
          </span>
        )}
        {keeps && draw !== undefined ? draw(NOTHING) : null}
      </>
    );
  }
  if (quiet) return null;
  const say = sayExplain(of, t, values);
  if (draw !== undefined) return <>{draw(say)}</>;
  if (help !== undefined) {
    const body = say.example === null ? say.said.join('\n\n') : <><p>{say.said.join(' ')}</p><pre className="payroll-file-example">{say.example}</pre></>;
    return <HelpHint label={help.label} title={help.title} body={body} placement={placement ?? 'bottom'} />;
  }
  return <IconButton icon="info" small={size === 'small'} context={say.said.join(' ')} {...(name === undefined ? {} : { name })} {...(placement === undefined ? {} : { placement })} />;
}
