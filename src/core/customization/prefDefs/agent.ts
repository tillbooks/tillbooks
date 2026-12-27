/**
 * THE AGENT OF EVERY PAGE (owner's picks of 24.12.2026, round 2412-3), the AGENT and HELP areas: four choices of one person.
 *
 *  - `agent.page_button`: the agent button at the top right of every page head (the pick, on). Off: no button, and the
 *    explanations stay at the spot, because nothing else would hold them.
 *  - `agent.panel_app`: where a question in the person's own words goes (the pick of 23.12.2026: the person's agent app).
 *    `auto` (the owner's words of 26.12.2026, «only if claude is setup, if there is another agent then we use different options»):
 *    the app of the agent that is connected, by the name it gave; one TILL knows no link for gets the question on the clipboard.
 *    `copy` opens nothing and puts the question on the clipboard.
 *  - `agent.read_sentences`: a typed sentence a page understands to the last word is answered by TILL (coordinator's ruling of
 *    26.12.2026 for the item units page, on). Off: every typed question goes to the agent.
 *  - `help.marks`: where a page's explanations live. `agent` (the pick, «All in the agent»): no (i) and no (?) on a page,
 *    each is a question in the panel. `page`: the marks as before.
 *
 * All four are `person` scope: how somebody reads a page is theirs in every company. None changes what anybody may see.
 */

import type { PrefArea, PrefDef } from './types.js';

const AGENT: PrefArea = { id: 'agent', label: { en: 'Agent', 'de-CH': 'Agent' } };
const HELP: PrefArea = { id: 'help', label: { en: 'Explanations', 'de-CH': 'Erklärungen' } };

export const AGENT_PANEL_PREFS: readonly PrefDef[] = [
  {
    key: 'agent.page_button',
    schema: { type: 'boolean' },
    default: true,
    scope: 'person',
    area: AGENT,
    label: { en: 'Agent button on every page', 'de-CH': 'Agent-Knopf auf jeder Seite' },
    description: {
      en: 'The button at the top right of a page opens the agent at the edge. It knows the page you are on.',
      'de-CH': 'Der Knopf oben rechts öffnet den Agenten am Rand. Er weiss, auf welcher Seite du bist.',
    },
  },
  {
    key: 'agent.panel_app',
    schema: { type: 'enum', values: ['auto', 'claude_desktop', 'claude_code', 'codex', 'cursor', 'copy'] },
    default: 'auto',
    scope: 'person',
    area: AGENT,
    label: { en: 'Your own question goes to', 'de-CH': 'Deine eigene Frage geht an' },
    description: {
      en: 'A question in your own words opens in your agent app, with the page you are on. You send it there.',
      'de-CH': 'Eine Frage in deinen Worten öffnet sich in deiner Agenten-App, mit der Seite, auf der du bist. Du schickst sie dort ab.',
    },
    valueLabels: {
      auto: { en: 'The agent that is connected', 'de-CH': 'Der verbundene Agent' },
      claude_desktop: { en: 'Claude', 'de-CH': 'Claude' },
      claude_code: { en: 'Claude Code', 'de-CH': 'Claude Code' },
      codex: { en: 'Codex', 'de-CH': 'Codex' },
      cursor: { en: 'Cursor', 'de-CH': 'Cursor' },
      copy: { en: 'Clipboard only', 'de-CH': 'Nur Zwischenablage' },
    },
  },
  {
    key: 'agent.read_sentences',
    schema: { type: 'boolean' },
    default: true,
    scope: 'person',
    area: AGENT,
    label: { en: 'TILL answers a sentence it understands', 'de-CH': 'TILL beantwortet einen Satz, den es versteht' },
    description: {
      en: 'A typed sentence TILL understands to the last word is answered at once from its own figures. Off: every typed question goes to your agent.',
      'de-CH': 'Einen getippten Satz, den TILL bis zum letzten Wort versteht, beantwortet es sofort aus den eigenen Zahlen. Aus: Jede getippte Frage geht an deinen Agenten.',
    },
  },
  {
    key: 'help.marks',
    schema: { type: 'enum', values: ['agent', 'page'] },
    default: 'agent',
    scope: 'person',
    area: HELP,
    label: { en: 'Explanations', 'de-CH': 'Erklärungen' },
    description: {
      en: 'Where the help of a page and its marked terms stand: as questions in the agent, or as marks on the page.',
      'de-CH': 'Wo die Hilfe einer Seite und ihre markierten Begriffe stehen: als Fragen im Agenten oder als Zeichen auf der Seite.',
    },
    valueLabels: {
      agent: { en: 'In the agent', 'de-CH': 'Im Agenten' },
      page: { en: 'On the page', 'de-CH': 'Auf der Seite' },
    },
  },
];
