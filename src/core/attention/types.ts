/**
 * G15, the attention hub: the shapes of the composition contract.
 *
 * The hub owns NO table (Pattern P5, the F00 posture): a composed answer that can drift from its
 * sources is worse than no answer at all. Everything here is a live read shape, produced per
 * workspace, per actor, never cached.
 *
 * A queue owes the hub a stable id, an owned label, a rail area, a registered read capability, a true
 * COUNT, a page of decision-shaped items, a declared urgency, a dismissal semantics and a deep link;
 * the hub owes back that it will never call a clearing verb, never re-label, never hide an open item,
 * never fabricate a count, never reorder inside a queue, never render one entity twice, never cross a
 * workspace, and never build a second place to look at the same record (design §5c).
 */

import type { VorschlagFigures } from '../agent/vorschlagPin.js';
import type { WorkspaceContext } from '../context.js';

/**
 * The urgency scale, English identifiers like every other §H-ENUM in the corpus. The de-CH labels
 * (`überfällig` / `fällig` / `offen`) render in the Studio; naming the enum in German would put a
 * real umlaut in a stored key and an ASCII transliteration in the code that reads it, which is how a
 * rendered string and a stored value drift apart.
 *
 * URGENCY IS DECLARED BY THE QUEUE, NEVER DERIVED FROM `since` (design §5b): `since` is when the item
 * entered the queue, and an old queue entry is not an overdue obligation. Only the owning module knows
 * which date matters, so only it may say `overdue`. One entity in two queues: the row that stays takes the
 * urgency and the due day its more urgent twin declared, as a pair; the hub still says nothing of its own.
 */
export const ATTENTION_URGENCY = ['overdue', 'due', 'open'] as const;
export type AttentionUrgency = (typeof ATTENTION_URGENCY)[number];

/** Higher number = more urgent, so a plain numeric compare ranks the list. */
export const URGENCY_RANK: Readonly<Record<AttentionUrgency, number>> = { overdue: 3, due: 2, open: 1 };

/**
 * D178 point 11, THE KIND OF A QUEUE: what the person is asked to do with its items, the second way to cut
 * Pendenzen (the first is the area). Declared by the queue, never derived from an item.
 *
 *  - `approve` (Genehmigen): a drafted agent act waits for a person's OK. Reserved for the Vorschläge,
 *    the only rows whose question is "is the agent's proposal right?" and the only rows a batch may act on.
 *  - `do` (Erledigen): work only a person can carry out (fetch, book, compare, sign, file).
 *  - `note` (Hinweise): something to look at and settle when convenient; nothing is lost while it waits.
 *
 * English identifiers like every §H-ENUM; the de-CH labels render in the Studio.
 */
export const ATTENTION_KINDS = ['approve', 'do', 'note'] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];

/**
 * The area order of the grouped list (D178 point 11, the owner's pick: Bank first). An area outside this
 * list sorts after it, in the order its queues register.
 */
export const ATTENTION_AREA_ORDER: readonly string[] = ['bank', 'accounting', 'sales', 'system'];

/** The two ways `attention_list` cuts Pendenzen into sections. The Studio reads `by_kind` and shows one list (D201). */
export const ATTENTION_GROUPINGS = ['by_area', 'by_kind'] as const;
export type AttentionGrouping = (typeof ATTENTION_GROUPINGS)[number];

/** `live` re-derives on every read; `stored` is a persisted row. Declared, not guessed (design §5b). */
export type Freshness = 'live' | 'stored';

/**
 * How an item LEAVES its queue, declared by the owning module. The hub never acts on it (§5c
 * guarantee 3); it is carried so a test can assert the hub offers no affordance that contradicts it.
 */
export type Dismissal = 'act_only' | 'module_dismiss' | 'supersede';

/** A deep-link descriptor the hub RESOLVES, never a redirect (OP3, §5c guarantee 7). */
export interface DeepLink {
  readonly route: string;
  readonly params: Readonly<Record<string, string>>;
}

/**
 * How an option renders on the row: ONE primary per row (the accent budget), the rest secondary;
 * `danger` confirms in place with a reason field; `link` is not a write at all, it opens the owning
 * surface for the hard case the row cannot settle by itself.
 */
export type DecisionRole = 'primary' | 'secondary' | 'danger' | 'link';

/**
 * One exit the owning surface offers for an item, carried on the row so the hub can act in place
 * (F-01, 2026-09-05). The verb is an EXISTING registry write; the hub mints none. `input` is the
 * whole fixed input beyond `workspaceId`: the caller spreads it as-is and adds nothing but the
 * human confirmation flag where `humanConfirm` says a person at the button is the P8 confirmation.
 *
 * The idempotency key is DERIVED HERE, per item and per decision, from the row's own identity plus
 * its decision generation (`decidedAt`, the flag event id), so a double click replays the first
 * write and a re-opened row is a new question. It is `attention:`-namespaced, never `kaizen:` or
 * `seed:`, because it is a product key and not a test key.
 */
export interface AttentionDecisionOption {
  /** Stable option id within the item: `apply`, `dismiss`, `approve`, `approve_allow`, `reject`, `resolve`, `open`. */
  readonly id: string;
  /** The existing registry write verb this option calls; `null` for a `link` option. */
  readonly verb: string | null;
  /** i18n key for the button label, in the owning surface's catalogue (never a rendered string). */
  readonly labelKey: string;
  readonly role: DecisionRole;
  /** The fixed input the call sends beyond `workspaceId`. Empty for a `link`. */
  readonly input: Readonly<Record<string, string | number | boolean>>;
  /** True when the verb takes `confirmed: true` from a human at the button (A21's P8 confirmation). */
  readonly humanConfirm?: boolean;
  /** True when the option takes a free-text reason before it runs (the reject confirm, J5.6). */
  readonly reasonField?: boolean;
  /**
   * D150: for a `reasonField` option that is NOT a rejection, the i18n keys of the confirm button and
   * of the reason placeholder (the defaults read as a rejection: "Ja, ablehnen", "Warum lehnst du ab?").
   */
  readonly confirmLabelKey?: string;
  readonly reasonPlaceholderKey?: string;
  /** The A24 capability the CLEARING verb needs; the hub hides the option when the actor lacks it. */
  readonly capability?: string;
  /** i18n key of a one-line hint rendered under the option (the D103 grant hint). */
  readonly hintKey?: string;
  /** For a `link` option: where it opens. */
  readonly deepLink?: DeepLink;
}

/**
 * One thing waiting for a decision. The smallest shape that supports every story in the design's §1.
 * The title names a pending DECISION ("Mahnlauf wartet auf Freigabe"), never a fact about the record
 * a stored row cannot keep true (design §5b).
 *
 * The fields from `decisionOptions` down are the F-01 additions (2026-09-05): every one is optional
 * and additive, so a consumer that reads only the day-one shape is unchanged.
 */
/** D202: what a settings Vorschlag changes, in both languages. */
export interface AttentionSettingChange {
  readonly key: string;
  readonly label: { readonly en: string; readonly 'de-CH': string };
  readonly area: string;
  /** The value in force now, in words ('' when the caller may not read the settings). */
  readonly from: { readonly en: string; readonly 'de-CH': string };
  readonly to: { readonly en: string; readonly 'de-CH': string };
  /** A protected setting: approved by a person, one at a time, never in a batch. */
  readonly personOnly: boolean;
  /** Approving it gives the agent more rights. */
  readonly widensAgent: boolean;
}

export interface AttentionItem {
  readonly queueId: string;
  /** OP3-registered kind + id: the collapse key (§5c guarantee 11) and the deep-link target. */
  readonly entityKind: string;
  readonly entityId: string;
  /** i18n key + params in the OWNING surface's catalogue (never a rendered string, mirrors P11). */
  readonly titleKey: string;
  readonly titleParams: Readonly<Record<string, string | number>>;
  readonly subtitleKey?: string;
  readonly subtitleParams?: Readonly<Record<string, string | number>>;
  /** Integer Rappen, rendered right-aligned tabular. Absent when the item carries no amount. */
  readonly amountMinor?: number;
  readonly currency?: string;
  /** ISO. Drives the "neu" tag. Nothing else: the order inside a queue is the queue's own. */
  readonly since: string;
  /** ISO. The date the urgency refers to, when there is one. */
  readonly dueAt?: string;
  readonly urgency: AttentionUrgency;
  readonly deepLink: DeepLink;
  /**
   * Set when a lower-ranked queue produced the SAME `entityKind`+`entityId` and was collapsed into
   * this row (§5c guarantee 11). The Studio names it in the subtitle; each queue's own count is
   * unaffected. Absent on a row with no collision.
   */
  readonly collapsedWithQueueId?: string;
  /** The exits the owning surface offers for this item, in render order. Absent when it offers none on the hub. */
  readonly decisionOptions?: readonly AttentionDecisionOption[];
  /** The match the owning module proposes, where it has one (`null` when it has none; absent when the queue has no notion of one). */
  readonly suggestedInvoiceId?: string | null;
  readonly suggestedInvoiceNumber?: string | null;
  /** The owning module's machine reason for the item's state (A21's `QrMatchReason`), plus its key in the owning catalogue. */
  readonly reasonCode?: string | null;
  readonly reasonKey?: string | null;
  /** The D118 C4 consequence of the row's write: the dial-capability key the Studio resolves (`agent.consequence.<cap>`) and the engine's own English sentence. `null` when the verb carries none. */
  readonly consequenceKey?: string | null;
  readonly consequence?: string | null;
  /** The actor who created the pending thing (a draft's proposer, a flag's reviewer), so the surface can keep the self-approve ban visible. A raw actor id: compared against `whoami.actor`, never rendered. */
  readonly proposedBy?: string;
  /**
   * WHO `proposedBy` is, in a form the Studio can put into words (DESIGN.md: an agent origin is named
   * in words, a machine id never reaches the screen): the agent seat, the local Studio seat, a member
   * (then `proposedByName` carries the display name the read model knows), or an actor the engine
   * cannot place. Resolved by the engine so no surface has to parse an actor string.
   */
  readonly proposedByKind?: ActorKind;
  readonly proposedByName?: string | null;
  /**
   * Critic N1 (what you approved is what runs), `agent_action` rows only: the key figures of the
   * record the Vorschlag acts on, frozen at the proposal (`agent/vorschlagPin.ts`), and whether that
   * record has changed since. A changed one cannot be approved (`vorschlag_stale`).
   */
  readonly figures?: VorschlagFigures | null;
  readonly changedSinceProposal?: boolean;
  /** D309 (R1-3): why it can no longer be approved, when nothing is known to have changed: TILL checks more now. */
  readonly staleReason?: 'no_pin';
  /**
   * D178 point 11: how many counted units this row stands for. Absent means 1; an aggregate row (one
   * Bankkonto's waiting lines) carries N, so the sum of the rows' counts IS the queue's true count and
   * the arithmetic badge = sections = rows is visible on the page.
   */
  readonly count?: number;
  /**
   * D178, set by the grouped `attention_list`: the area and the kind of the row. The kind is the queue's,
   * unless the item says otherwise (a Vorschlag that can no longer be approved waits for a person to act:
   * `do`, never `approve`).
   */
  readonly area?: string;
  readonly kind?: AttentionKind;
  /** D178 point 5 (critic N4 M1): a Vorschlag the batch may approve: a decision on a bank line, unchanged. */
  readonly batchable?: boolean;
  /** Critic N4 R2-M2, on a batchable Vorschlag: approving it mints a journal entry (else it books nothing). */
  readonly posts?: boolean;
  /** D178: a Vorschlag the engine voided as stale, kept listed while the bank line it names is open. */
  readonly stale?: boolean;
  /**
   * N03 (D183), a mined Buchungsregel's Vorschlag only: who it is for, how often it was booked so, its
   * backtest, and the newest bookings it was found in. Computed when read (`minedProposalFacts`).
   */
  readonly ruleProposal?: AttentionRuleProposal;
  /** N04 (D183): the offer "künftig automatisch" of a proven Buchungsregel (its Vorschlag row). */
  readonly autobookOffer?: AttentionAutobookOffer;
  /** N04 (critic F5): a Dauerbuchung's Vorschlag (drafted by `system`) names who set the schedule. */
  readonly scheduledBy?: { readonly actor: string; readonly agent: boolean };
  /** D202: a settings Vorschlag in words (`vorschlaege.ts`): what it changes, from what to what. */
  readonly settingChange?: AttentionSettingChange;
  /** N04 (D183): one day's automatic bookings (the digest card, queue `autopilot`). */
  readonly autobookDigest?: AttentionAutobookDigest;
}

/** N04: the words and figures of an autobook offer (N04 §2 US-N04.1). */
export interface AttentionAutobookOffer {
  readonly standardId: string;
  readonly counterparty: string;
  readonly label: string | null;
  readonly cleanUses: number;
  readonly ceilingMinor: number;
  readonly currency: string;
}

/** N04: one digest day, every line booked automatically on it and every line the rule left to a person. */
export interface AttentionAutobookDigest {
  readonly day: string;
  readonly lines: readonly {
    readonly bankTxnId: string;
    readonly standardId: string;
    readonly counterparty: string;
    readonly ruleLabel: string | null;
    readonly amountMinor: number;
    readonly currency: string;
    readonly lineDate: string;
    /** Booked lines: the entry and whether it still stands; not-booked lines: null and the reason. */
    readonly entryId: string | null;
    readonly stands: boolean;
    readonly reason: string | null;
    /** Whether the rule's grant is still live ("Automatik aus" applies). */
    readonly grantLive: boolean;
  }[];
}

/** N03: the words and figures of a mined rule's Vorschlag (N03 §6). */
export interface AttentionRuleProposal {
  readonly counterparty: string;
  readonly repeats: number;
  /** The backtest: since when (`YYYY-MM-DD`), booked hits, of them booked exactly so. */
  readonly since: string;
  readonly hits: number;
  readonly identical: number;
  /** The line the rule is saved from (the editor's "Anpassen" opens it). */
  readonly bankTxnId: string;
  readonly evidence: readonly { readonly bankTxnId: string; readonly date: string; readonly amountMinor: number; readonly currency: string }[];
}

/** How an actor id is named on screen: the words for a seat, or a member's display name. */
export type ActorKind = 'agent' | 'studio' | 'member' | 'unknown';

/**
 * A provider: one owning module's registration of one pending state. A build-time constant, identical
 * in every workspace; the data it produces is per workspace, per actor, live.
 */
export interface QueueProvider {
  readonly queueId: string;
  /** i18n key for the queue label, in the owning surface's catalogue. */
  readonly labelKey: string;
  /** A known area key (`bank`, `sales`, ...): one taxonomy for rail, palette and hub. */
  readonly area: string;
  /**
   * D178 point 11: the queue's kind. Optional on the TYPE only so a module the hub does not own can be
   * registered with `withKind` at its registration line; the registration guard refuses a REGISTERED
   * provider without one.
   */
  readonly kind?: AttentionKind;
  /**
   * D178 point 11: the area's own working queue, listed right after the Vorschläge inside its area (the
   * bank lines inside Bank).
   */
  readonly lead?: boolean;
  /** Stands before every area inside its kind (G04 item 18: the agent's rights after a restore). */
  readonly first?: boolean;
  /**
   * Who sees the queue, where one capability cannot say it: asked in place of `readCapability`. A queue it refuses counts nowhere.
   */
  readonly mayRead?: (ctx: WorkspaceContext) => boolean;
  /** A REGISTERED A24 capability. A provider whose capability does not resolve fails registration. */
  readonly readCapability: string;
  /** The cross-queue tie-break rank; LOWER wins the same-entity collapse. */
  readonly rank: number;
  readonly freshness: Freshness;
  readonly dismissal: Dismissal;
  /** The owning surface route this item opens; MUST be in `ROUTED_SURFACES` or registration fails. */
  readonly deepLinkRoute: string;
  /** A true COUNT query over the pending rows: never a list length, never truncated, never cached. */
  count(ctx: WorkspaceContext): number;
  /** A page of items in the queue's own order. The hub ranks across queues, never within one. */
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[];
}

/** One queue's summary line, as `attention_summary` returns it. */
export interface AttentionQueueSummary {
  readonly queueId: string;
  /**
   * The provider's own label key (`QueueProvider.labelKey`), carried so a surface that has no
   * `attention.queueLabel.<queueId>` entry for a queue still names it in words, never as a raw key.
   */
  readonly labelKey: string;
  readonly area: string;
  /** D276: the page the queue opens (its `deepLinkRoute`); the queues of one route add up to `routes[]`'s count. */
  readonly route: string;
  /** D178: the queue's kind (additive; the summary's meaning is unchanged). */
  readonly kind?: AttentionKind;
  readonly count: number;
  readonly topUrgency: AttentionUrgency;
}

/** D178 point 11: one section of the grouped `attention_list`. */
export interface AttentionSection {
  /** An area key (`bank`, ...) under `by_area`, a kind (`approve`, ...) under `by_kind`. */
  readonly key: string;
  /** The sum of the units of ALL this section's rows, over every page. */
  readonly count: number;
  /** The queues whose rows this section holds, in registry order. */
  readonly queues: readonly string[];
  /** One page of rows, in section order. */
  readonly items: readonly AttentionItem[];
  /** Present when more rows follow: pass it back with `section` to read the next page. */
  readonly nextCursor?: string;
}

/** The default list cap: 5 rows in the urgency list, and the fixture size the registry guard exceeds. */
export const ATTENTION_LIST_CAP = 5;
