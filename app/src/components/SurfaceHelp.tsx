/**
 * G17's surface-title help glyph: the existing `HelpHint` "?" beside a surface's heading, showing
 * the surface's own help entry (`help.<SurfaceDir>` in its message catalogue: the help-entry SHAPE
 * of spec §6). A surface that has authored NO entry renders NO glyph at all (G16's
 * absence-renders-nothing rule applied to copy), which is what lets the corpus fill in
 * incrementally without shipping empty panels; the landing gate in `test/guidance/` is what keeps
 * "incrementally" from meaning "never" (D101).
 *
 * The entry's declared concepts render as the panel's related terms: choosing one replaces the
 * content in place with that Begriff, and Esc still returns to the glyph, the original trigger.
 */
import { createContext, useContext, useRef, useState, type ReactNode } from 'react';

import { useExplain, useMarkMoves, useMarksInAgent, type Explanation } from '../app/agent/store';
import { useI18n } from '../i18n';
import { conceptByKey, docsUrl, surfaceHelp } from '../lib/guidance';
import { PHONE, useMedia } from '../lib/useMedia';
import { conceptContent } from './ConceptTerm';
import { HelpHint, type ConceptRef, type HelpHintProps } from './HelpHint';
import { HelpGlyph } from './icons';
import { explainHanded, sayExplain } from './PageExplain';
import type { PageExplainKey } from './pageExplains';
import type { OverflowMenuItem } from './OverflowMenu';

/** The page's one explaining sentence (`SurfaceHeader` `about`): it opens the page's help instead of standing under the title. */
export const SurfaceAbout = createContext<PageExplainKey | null>(null);

/**
 * On a phone the head of a list has no room for the (?): it is the last entry of the page's «Mehr», and the help opens in the
 * middle of the screen. Hands back what the head shows, what «Mehr» gets, and the open help.
 */
export function useHeadHelp(surface: string): { help: ReactNode; more: OverflowMenuItem[]; panel: ReactNode } {
  const { locale, t } = useI18n();
  const phone = useMedia(PHONE);
  const [open, setOpen] = useState(false);
  /** «Mehr» has the focus again once its entry acts: the help hands it back there. */
  const from = useRef<Element | null>(null);
  const entry = surfaceHelp(locale, surface);
  const moved = useMarksInAgent();
  const ask = () => {
    from.current = document.activeElement;
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    if (from.current instanceof HTMLElement) from.current.focus();
  };
  // «All in the agent»: no entry in «Mehr» either; the help hands its words to the panel.
  if (!phone || entry === null || moved) return { help: <SurfaceHelp surface={surface} />, more: [], panel: null };
  return {
    help: undefined,
    more: [{ key: 'help', glyph: <HelpGlyph size={16} />, label: t('help.surface', { title: entry.title }), rule: true, onSelect: ask }],
    panel: open ? <SurfaceHelp surface={surface} onClose={close} /> : null,
  };
}

/**
 * `onClose`: it stands open in the middle of the screen, without a (?) of its own.
 *
 * «ALL IN THE AGENT», second cut (lane file `agent-every-page.md`): only a fixed guidance entry moves into the panel. What is
 * handed over is the entry looked up by key and nothing else. The one sentence of the page (`about`) is a key of the closed list
 * (`pageExplains.ts`) and answers the same question, before the entry.
 */
export function SurfaceHelp({ surface, onClose }: { surface: string; onClose?: () => void }) {
  const { locale, t } = useI18n();
  const about = useContext(SurfaceAbout);
  const entry = surfaceHelp(locale, surface);
  const { moved, anchor } = useMarkMoves((entry !== null || about !== null) && onClose === undefined);
  const sentence = about === null ? null : explainHanded(about, t);
  const help = entry === null ? null : pageHelpHanded(surface, locale, t);
  useExplain(!moved ? null : sentence === null || help === null ? (help ?? sentence) : { ...help, body: `${String(sentence.body)}\n\n${String(help.body)}` });
  if (moved) return <span ref={anchor} hidden />;
  return <SurfaceHelpOnPage surface={surface} {...(onClose === undefined ? {} : { onClose })} />;
}

/** What the page's help hands to the panel: its guidance entry by key, in the panel's shape. Null without an entry. */
export function pageHelpHanded(surface: string, locale: 'de-CH' | 'en', t: (key: string, params?: Record<string, string | number>) => string): Explanation | null {
  const entry = surfaceHelp(locale, surface);
  if (entry === null) return null;
  const seeAlso: ConceptRef[] = entry.concepts
    .map((key) => {
      const target = conceptByKey(key);
      return target === undefined ? null : { key, term: target.term[locale] };
    })
    .filter((ref): ref is ConceptRef => ref !== null);
  return { kind: 'page', ofNow: true, question: t('agentPanel.q.page'), body: entry.body, seeAlso, ...(entry.docsPath === undefined ? {} : { learnMore: { href: docsUrl(entry.docsPath), label: t('help.docs') } }) };
}

function SurfaceHelpOnPage({ surface, onClose }: { surface: string; onClose?: () => void }) {
  const { locale, t } = useI18n();
  const aboutKey = useContext(SurfaceAbout);
  const about = aboutKey === null ? null : sayExplain(aboutKey, t).said.join(' ');
  const [open, setOpen] = useState(false);
  /** null shows the surface entry itself; a key shows that concept (seeAlso replacement in place). */
  const [shownConcept, setShownConcept] = useState<string | null>(null);

  const entry = surfaceHelp(locale, surface);
  if (entry === null) {
    // No entry, NO glyph: absence renders nothing. A page that explains itself in one sentence still says it.
    return about === null ? null : <HelpHint label={t('help.surface', { title: surface })} title={surface} body={about} />;
  }

  let content: Pick<
    HelpHintProps,
    'title' | 'body' | 'articles' | 'seeAlso' | 'onSeeAlso' | 'learnMore' | 'handoff'
  >;
  const shownEntry = shownConcept === null ? undefined : conceptByKey(shownConcept);
  if (shownEntry !== undefined) {
    content = conceptContent(shownEntry, locale, t, setShownConcept);
  } else {
    const seeAlso: ConceptRef[] = entry.concepts
      .map((key) => {
        const target = conceptByKey(key);
        return target === undefined ? null : { key, term: target.term[locale] };
      })
      .filter((ref): ref is ConceptRef => ref !== null);
    content = {
      title: entry.title,
      body: about === null || typeof entry.body !== 'string' ? entry.body : `${about}\n\n${entry.body}`,
      seeAlso,
      onSeeAlso: setShownConcept,
    };
    if (entry.docsPath !== undefined) {
      content.learnMore = { href: docsUrl(entry.docsPath), label: t('help.docs') };
    }
  }

  return (
    <HelpHint
      label={t('help.surface', { title: entry.title })}
      open={open || onClose !== undefined}
      onOpen={() => {
        setShownConcept(null);
        setOpen(true);
      }}
      onClose={onClose ?? (() => setOpen(false))}
      {...(onClose === undefined ? {} : { placement: 'center' as const })}
      {...content}
    />
  );
}
