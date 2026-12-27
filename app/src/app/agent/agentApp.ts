/**
 * WHERE A QUESTION IN THE PERSON'S OWN WORDS GOES (the owner's answer of 26.12.2026): Claude is opened directly «only if claude
 * is setup, if there is another agent then we use different options».
 *
 *  - WHICH agent: the name an agent gives when it connects (`delivery_status`: `agent` heard by this process, else `lastAgent`
 *    out of the books), matched word for word against the names below. One that is not known gets no link: copied.
 *  - WHETHER its app is there: only TILL's own window can know. Its shell asks the system which app answers the link, opens it
 *    and says so; where none does, the question is copied. A browser cannot ask, so there the link is tried.
 *
 * Every link only fills the question in; the person sends it in the app. The shells carry the same list of links and let
 * nothing else through (`packaging/desktop/lib.mjs`, `packaging/macos/TillApp.swift`).
 */
export type AgentApp = 'claude_desktop' | 'claude_code' | 'codex' | 'cursor';

/** The name each agent declares at `initialize` (MCP `clientInfo.name`). */
const APPS: Readonly<Record<string, AgentApp>> = {
  'claude-ai': 'claude_desktop',
  'claude-code': 'claude_code',
  codex: 'codex',
  'codex-mcp-client': 'codex',
  cursor: 'cursor',
  'cursor-vscode': 'cursor',
};

/** The app of a connected agent by its own name, or null where TILL knows no link for it. */
export const appOfAgent = (client: string | null): AgentApp | null => (client === null ? null : (APPS[client.trim().toLowerCase()] ?? null));

const LINKS: Readonly<Record<AgentApp, { start: string; most: number }>> = {
  claude_desktop: { start: 'claude://claude.ai/new?q=', most: 12000 },
  claude_code: { start: 'claude-cli://open?q=', most: 4500 },
  codex: { start: 'codex://threads/new?prompt=', most: 9000 },
  cursor: { start: 'cursor://anysphere.cursor-deeplink/prompt?text=', most: 9000 },
};

/** The address that opens the person's agent app with the question filled in; null where nothing opens. */
export function agentAppAddress(app: string, question: string, client: string | null = null): string | null {
  const to = app === 'auto' ? appOfAgent(client) : Object.hasOwn(LINKS, app) ? (app as AgentApp) : null;
  return to === null ? null : LINKS[to].start + fitted(question, LINKS[to].most);
}

/** Half a character, left where a cut goes through an emoji: it cannot stand in an address. */
const HALF = /\p{Surrogate}/gu;

/** The question as it stands in an address, cut so that the ADDRESS keeps under the length (an umlaut takes six places there). */
function fitted(question: string, most: number): string {
  let text = question.slice(0, most);
  let coded = encodeURIComponent(text.replace(HALF, ''));
  while (coded.length > most && text.length > 0) {
    text = text.slice(0, Math.max(0, text.length - Math.ceil((coded.length - most) / 3)));
    coded = encodeURIComponent(text.replace(HALF, ''));
  }
  return coded;
}

interface Bridges {
  till?: unknown;
  tillAgent?: { postMessage(message: unknown): Promise<unknown> };
}
const bridges = (): Bridges | undefined => (window as unknown as { webkit?: { messageHandlers?: Bridges } }).webkit?.messageHandlers;

/** Whether the page runs in TILL's own window: both shells show TILL's own bridge (the bare object may exist in Safari). */
const inTillWindow = (): boolean => bridges()?.till != null;

/**
 * Hand the address over. In TILL's own window the shell opens it and says whether an app took it (an older shell without that
 * door: no). In a browser a frame nobody sees takes it, so the page is never left over a draft that is not saved; whether an
 * app answered, a page cannot know there.
 */
export async function openAgentApp(address: string): Promise<boolean> {
  if (inTillWindow()) {
    try {
      return (await bridges()?.tillAgent?.postMessage(address)) === true;
    } catch {
      return false;
    }
  }
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.src = address;
  document.body.appendChild(frame);
  window.setTimeout(() => frame.remove(), 4000);
  return true;
}

interface Heard {
  client?: unknown;
  lastSeenAt?: unknown;
}
/** Which agent is connected, out of `delivery_status`: of the one heard by this process and the last one in the books, the newer. */
export function connectedAgent(status: unknown): { client: string | null } | null {
  const s = status as { agent?: Heard | null; lastAgent?: Heard | null } | null;
  const seen = [s?.agent, s?.lastAgent].filter((x): x is Heard => x != null);
  if (seen.length === 0) return null;
  const at = (x: Heard) => (typeof x.lastSeenAt === 'string' ? x.lastSeenAt : '');
  const named = seen.filter((x) => typeof x.client === 'string').sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));
  return { client: named.length === 0 ? null : (named[0]!.client as string) };
}

/**
 * Hand the question over, or copy it where no app took it. The Mac's web view lets a page write to the clipboard only right at
 * the person's key press, and the shell's answer comes after it. So the write starts at once and waits for the answer: it is
 * filled when no app was opened and dropped when one was.
 */
export async function openOrCopy(address: string | null, text: string): Promise<'opened' | 'copied' | 'no_copy'> {
  const opened = address === null ? Promise.resolve(false) : openAgentApp(address);
  const write = async (): Promise<boolean> => {
    try {
      if (address !== null && inTillWindow() && typeof ClipboardItem === 'function' && typeof navigator.clipboard.write === 'function') {
        const words = opened.then((yes) => {
          if (yes) throw new Error('opened');
          return new Blob([text], { type: 'text/plain' });
        });
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': words })]);
      } else if (!(await opened)) await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };
  const wrote = write();
  if (await opened) {
    await wrote;
    return 'opened';
  }
  return (await wrote) ? 'copied' : 'no_copy';
}
