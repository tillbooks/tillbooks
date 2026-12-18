# TILL design law

This is not a mood board. It is the law the Studio builds to. When a design question comes up, the
answer is here, and if it is not here, the answer gets added here before it gets built.

The product is used by people who did not want to be doing accounting. Respect that: calm, quiet,
legible, fast to scan, impossible to mistrust.

## The one-line brief

A till is a cash drawer: plain, sturdy, unremarkable, and completely trusted. Build that.

## The direction: Brass

TILL sits deliberately in the Stripe / Linear / Vercel band of operator tools: conventional over
original, dense but legible, colour held in reserve. We are not trying to win a dribbble contest.
The product earns trust the way a good ledger does, by being the same every time you open it.

The Brass system, in one paragraph: the ground is warm paper in **light mode, which is the
default**, and walnut in dark. Dark is a **first-class parity theme**, built and judged alongside
light, never an afterthought. There is **one accent**, brass, and it is spent only on attention
(focus, the selected item, the single primary action on a surface), never on decoration. Money has
its own semantics, status has its own colours, and neither borrows the accent.

**Brass replaced Pine on 29.07.2026 (D53), and the reason is a measurement rather than a taste.**
Pine's accent and its success colour measured **8.5 &Delta;E apart in dark**, below the ~10 where
the eye stops resolving two colours, so the sentence this document used to carry, that success
"never reads as the accent", was false in the theme where it mattered. The cause is structural:
status is green, amber and red, so an accent must clear all three, and only achromatic ink and blue
can. Blue is the Ink palette D5 already retired. Brass is the one colour that is neither a status
nor an arbitrary pick: it is the metal of the drawer the product is named after.

**Warning is orange, not amber, and that is a consequence.** Brass occupies amber. Do not tidy warn
back toward yellow without re-measuring, because it will collide with the accent.

**Every pair is measured, not asserted.** Both themes clear 18 contrast gates and all 6
accent-and-status separation pairs at 25 &Delta;E or better. The numbers live next to the values in
[tokens/tokens.css](tokens/tokens.css). Re-run them before changing any colour.

The values live in [tokens/tokens.css](tokens/tokens.css), **the source of truth and the only file
the Studio imports.**

> **There is no JSON export of the tokens, and re-creating one needs a consumer first.**
> `tokens/tokens.json` existed until 2026-07-29 and was deleted: it still carried the retired
> **Ink** system (`#f6f7f9` grounds, `#35618e` accent) where the CSS is **Pine** (`#f6f5f2`,
> `#2f6153`, per D5), it was described here as "the same values for the asset pipeline", and there
> was no asset pipeline. Nothing imported it. An unconsumed file that contradicts the source of
> truth is worse than no file, because an agent that reads it gets a palette this product retired.
> If a real consumer appears, generate the JSON from the CSS in a build step rather than hand-keeping
> a second copy.

Never hardcode a
hex in a component.

## The forbidden list

The previous iteration of this product hit three of the most common AI-generation tells at once:
near-black ground by default, a neon accent, and a border around everything. That is not a style, it
is the statistical median of every generated interface, the safe average a model reaches for when
nobody has decided anything. TILL has decided. These are banned by name so no future author,
human or model, drifts back:

- **Neon-on-dark.** No cyan or violet glow, no glowing card borders, no accent-glow backgrounds.
- **Dark mode as the default reflex.** Dark exists and is first-class, but light is the ground.
- **A 1px gray border around every card.** A box around everything is separation by laziness.
  Separation comes from a background step (`--t-bg` to `--t-bg-elev`) and from spacing. A hairline
  (`--t-border`) appears only where a boundary genuinely helps: a table rule, an input edge.
- **Purple-to-blue gradient washes and gradient text.** No gradient exists to look modern.
- **Glassmorphism.** Backdrop blur, translucent frosted fills, frosted overlays: already banned,
  stays banned. A cash drawer is not frosted.
- **Three rounded cards in a row as a hero layout.**
- **Emoji as section markers or status.** Status is a glyph, not a face.
- **Multi-coloured headlines, and the accent on part of a title.** A heading is one ink, full stop.
  Colouring one word of a headline, or underlining part of it with the accent, is the statistical
  median of AI landing pages (owner-banned by name, 30.07.2026). The accent budget never includes
  type decoration, and a headline that needs a highlighted word is a headline that has not decided
  what it says.
- **Everything centered.** This is a data tool. Text left-aligns, money right-aligns.
- **The accent bar or rail on the side of a card or nav item.** The left-line active-nav indicator
  is explicitly retired. Active nav is a tinted pill (see Navigation).
- **No em dashes**, anywhere, ever. Colon, comma, or parentheses. CI enforces it.

Also still banned from the old law, still true: no stock illustration, no isometric people pointing
at charts, no exclamation marks in product copy, no hero copy saying "effortless", "seamless",
"supercharge", "unlock", or "revolutionize", and never more than one accent colour on a screen.

## Colour

### The Brass palette

Every colour on screen is one of these tokens, defined per theme in `tokens.css`:

| Token | Role |
|---|---|
| `--t-bg` | The page. Warm paper in light (`#f7f4ee`), walnut in dark (`#221e19`, L* 11.5, deliberately not near-black). |
| `--t-bg-soft` | Header strip inside a panel, hover fills. |
| `--t-bg-elev` | The elevated panel (`#fffdf8` light, `#29241e` dark). |
| `--t-bg-code` | Code and raw-value surfaces. |
| `--t-border` | The hairline. Used sparingly, never on every card. |
| `--t-border-strong` | Emphasis or hover boundary. |
| `--t-text` | One solid walnut ink for copy (`#1f1b16` light, `#efe8dc` dark). |
| `--t-text-dim` / `--t-text-faint` | Two dimmer support steps. Faint never carries meaning: it is for placeholders, disabled controls and decorative glyphs only (K-36), because it measures 3.15 to 3.6:1, under the 4.5:1 text floor. A label, a status word, a table head or an icon button's glyph is dim or ink. |
| `--t-accent` | Brass (`#7a5a16` light, `#e0b444` dark). The one attention signal. |
| `--t-accent-dim` | Hover, pressed, stronger. |
| `--t-accent-soft` | The tinted fill: active nav pill, selection. |
| `--t-on-accent` | Text or icon on an accent-filled surface. Dark's accent is light, so its on-accent goes dark. |
| `--t-success` / `--t-warn` / `--t-danger` | Status. Separate from the accent, never the only carrier of meaning. |
| `--t-on-danger` | Text or icon on a danger-FILLED surface (a destructive button). Its own token, never a borrow of `--t-on-accent`: the on-colour is tuned to the danger fill, so the two stay decoupled if either fill moves. |

### Token discipline

- **Only defined `--t-*` tokens reach a component.** No hardcoded hex, ever: the phantom-variable
  audit found 15 surfaces painting a retired palette through `var(--accent, #0f766e)` fallbacks,
  which is exactly the failure this rule exists to prevent. The translucent values declared in
  `tokens.css` (the scrim `--t-scrim`, the soft tints and the shadows) are the one allowlisted
  exception, and the guard test enforces the rest: a surface paints a scrim with `var(--t-scrim)`,
  never its own `rgba()`.
- **Every new token is defined in BOTH themes** in the same commit. A token that exists in one theme
  is an un-themed element waiting to ship.
- Density and spacing are tokens too (`--t-control-h`, `--t-row-h`, `--t-row-head-h`,
  `--t-row-pad-y`, `--t-cell-pad-x`, `--t-font-table`, `--t-space-*`): a component that restates
  their values in pixels has opted out of the density toggle and the grid at once.

### Accent discipline

The accent is a budget, not a paint. It marks exactly three things: **focus** (the soft ring: an
accent border plus a faint halo), **the selected item** (nav pill, selected row), and **the single
primary action** on a surface. If two
things both want the accent, one of them does not deserve it. An accent used as decoration stops
working as a signal, which is the only job it has.

**One exemption, on purpose** (K-11, D137): the selected segment of a `Segmented` control is a
neutral raise (`--t-bg-elev` and a `--t-border` hairline on a `--t-bg-soft` track), never the
accent. A period switch or a list/board toggle beside the nav pill, a selected row and the one
primary would otherwise make four accents on one screen.

### Money

Money never uses the accent. It has its own two semantics:

- **Debit / positive / incoming**: plain `--t-text`. Money coming in is normal, not celebratory.
- **Credit / negative / outgoing**: `--t-danger`, but only in the sign or a glyph, never a filled
  red row. A ledger page full of red boxes reads as an emergency; a minus sign reads as a fact.
- **Open payables are shown positive** (K-39, D137). Kreditoren shows what is owed as a positive
  amount, as the Übersicht tile and the payment run already do: a Treuhänderin reads there what she
  owes, and a minus there reads as a credit with the supplier. The minus is reserved for credit
  notes and reversals. This is display only; no engine value, sign or posting changes.

- **Incoming money in a list row carries a small `--t-success` plus** (D208, 18.11.2026); the figure itself stays
  in ink. The minus of outgoing money keeps `--t-danger` in the sign only.

### Status

`--t-success`, `--t-warn`, `--t-danger` are status, not brand. Status is never carried by colour
alone: always icon plus text, so a colour-blind operator and a grayscale printout read the same.

**Separation from the accent is a measured gate, not an intention.** Every status colour sits at
least **25 &Delta;E** from the accent and from every other status colour, in both themes. This rule
exists because the sentence it replaces ("success is a lighter leaf green so it never reads as the
accent") was an intention, and the values behind it measured 8.5 &Delta;E in dark. An intention
cannot fail a build; a number can.

### Light default, dark parity

Light is the default ground. Dark is not a filter over light: every dark value is chosen, including
the inverted on-accent relationship. **Parity is a gate**: every surface is judged in both themes
before it ships, and an un-themed element is a defect, not a polish item.

## The brand mark

**A wordmark plus a drawer glyph** (W13, chosen 29.07.2026, D53). The glyph is the till itself: a
drawer face, its split, and the pull, drawn as three straight elements on the 8-pt grid with no
curves to lose at 16px. It is stroked in the accent, so the identity spends one thin stroke of the
budget rather than a filled block.

- **The wordmark is `TILL`, in caps.** TILL is an acronym (Trusted Independent Ledger Library), so
  caps is the name and not emphasis. This is the one deliberate exception to the sentence-case rule
  below, and it does not license Title Case anywhere else.
- Inter 700, letter-spacing `-0.04em`, set solid beside the glyph.
- **The same object at every size.** The glyph in the header is the glyph in the favicon is the
  glyph in the social avatar. A wordmark that degrades to a bare letter in a browser tab was the
  reason the wordmark-only direction lost.
- The mark never uses a second colour, a gradient, or a container tile.


## Type

**Inter, self-hosted.** One typeface. No second display face, no exceptions.

- Weights 400, 500, 600, 700. **700 is the ceiling.** Nothing heavier.
- No all-caps and no Title Case. Sentence case everywhere. All-caps hurts German compounds
  (`Vorsteuerabzug`, `Mehrwertsteuerabrechnung`) badly, and Swiss German is full of them.
- Tabular numerals (`font-variant-numeric: tabular-nums`) for **every** money figure, account
  number, and date column. Money that shifts as it updates is money you do not trust.
- **A money figure never wraps** (K-18, D137): `white-space: nowrap` and a minimum width belong to
  the money cell (`.t-money`, `td[data-money]`), so "CHF" and its amount stay on one line and a text
  column beside it gives up the width instead.
- Line length caps at ~72 characters for prose.

### The scale (UI polish round 2, K-37, D137)

Nine sizes (seven from D137, two added by D154), each with the one line height it travels with, as
theme-independent tokens in `tokens.css` (like density). Before this the law named no size, so
every surface chose one: 35 values, 129 of them fractional pixels, and the most common size was not
the body size.

| Step | Size / line | Tokens | For |
|---|---|---|---|
| xs | 11 / 16 | `--t-font-xs`, `--t-lh-xs` | Badge numbers only |
| sm | 12 / 16 | `--t-font-sm`, `--t-lh-sm` | Captions, table heads, section labels, kbd |
| md | 13 / 18 | `--t-font-md`, `--t-lh-md` | Secondary lines, small buttons, dense Kompakt tables |
| body | 14 / 20 | `--t-font-body`, `--t-lh-body` | Running interface text |
| lg | 16 / 24 | `--t-font-lg`, `--t-lh-lg` | Section and dialog titles |
| xl | 20 / 28 | `--t-font-xl`, `--t-lh-xl` | Surface titles |
| 2xl | 24 / 32 | `--t-font-2xl`, `--t-lh-2xl` | The one headline figure (the Übersicht total, a closing sum) |
| 3xl | 28 / 34 | `--t-font-3xl`, `--t-lh-3xl` | A surface title at its largest (Ruhig 3, D154) |
| display | 32 / 40 | `--t-font-display`, `--t-lh-display` | A surface's one key figure, weight 600 (Ruhig 3, D154) |

- **A surface reaches for a step; it never types a size.** The shared core (`tokens.css`,
  `global.css`, `motion.css`) carries no literal size and the rest of the Studio ratchets down:
  `test/style/type-scale.test.mjs` holds both, and the agent that migrates a surface lowers its
  ceiling in the same commit.
- **A size travels with its line height.** The body's own line is written as the unitless ratio of
  its pair (20 / 14): a length line height inherits as a length, and a 24px figure that states only
  its size would otherwise sit in a 20px line. The one line off the scale is help prose at its
  440px measure, which keeps the 1.55 reading leading Part A gave it.
- **Secondary text is dimmer or smaller, never bold and dim** (K-23). Section labels and table
  heads are 12px/500 in `--t-text-dim`; a ghost button's label is 13px/500 in `--t-text` (its missing
  edge already makes it the quiet one); 600 belongs to titles and the leading cell of a row, in the
  ink. Bold and dim together is the inverted hierarchy the round-2 audit measured on every table
  head and ghost row action.
- **No CSS case transforms.** The catalogue writes the case the words are read in; a
  `text-transform: uppercase` over "Aktiven" is the all-caps German compound this section bans.
- `--t-text-faint` is an edge tone (a placeholder, a disabled control, a decorative glyph), never
  text a person has to read.
- Icons come in 16, 20 and 24px with one stroke width (1.75), all from `app/src/components/icons`;
  12 and 14 retire as surfaces migrate (see "Icon vocabulary").
- Radii stay on the existing scale: `--t-radius-sm` 6, `--t-radius-md` 10, `--t-radius-lg` 14, and
  `--t-radius-full` for pills. **A card rounds by its own token** (D214 round 2, 20.11.2026): `--t-radius-card`,
  14px by default and the person's `appearance.card_radius` (large 14, medium 10, small 6); fields and buttons
  keep `--t-radius-md`, so a card and a control never read as one shape.

## Layout and surfaces

- **8-pt grid.** Every gap, pad, and size is a multiple of 8 (4 is allowed for optical nudges
  only). The scale is `--t-space-1` through `--t-space-8` in `tokens.css`.
- One fixed rail and one scrolling `<main>`. No right dock: D167 (14.10.2026) retired the A35 agent
  dock that D102 had allowed, because it hid the page on a laptop and doubled decisions the page
  already showed. Agent Vorschläge are decided in Pendenzen, live sessions have their page under
  Agent. A panel that wants a column of its own belongs on a route. The rail never scrolls.
- **The /bank detail area docks right or bottom, inside its own route (D178).** Its position is a
  per-person setting: automatic (the default: decided when the page opens, bottom at 8 or fewer open
  lines, right above that, never re-decided while you work), right, or bottom. Drag the area by its
  header to the other edge to dock it there, drag the divider to resize it; both are remembered per
  person, and the dock buttons in its header plus arrow keys on the divider are the keyboard path.
  X and Escape close it. On /bank the page itself never scrolls: the list and the detail area each own
  their scroll, and the toolbar and the table head stay put. A split inside one route is not a dock
  beside every page, so D167 holds.
- Density is a feature. This is a data tool, not a landing page. Rows are compact and scannable.
- **One global density toggle, Komfortabel or Kompakt** (D118 B3), never per-table density menus.
  It sits in the status dot's menu beside "Dunkles Design" (D210), persists per user, and works by stamping
  `data-density` on the document root, where the token stylesheet keys the compact values
  (`--t-control-h`, `--t-row-h`, `--t-row-pad-y`, `--t-cell-pad-x`, `--t-font-table`).
  Komfortabel is the ground and equals the default look; Kompakt tightens control height, row
  height, table type and money-row rhythm, and lands EXACTLY on the D116 32px dense-band floor,
  never below it. Surfaces opt in by using the shared control and money-cell primitives, so the one
  toggle costs nothing per surface.
- **Scrollbars are native, thin and tokenised** (D118 B1). `scrollbar-width: thin` and a token
  `scrollbar-color` (`--t-border-strong` thumb on the `--t-bg` track) are declared ONCE on the root
  and inherit everywhere, correct in both themes; the scrolling main reserves its gutter with
  `scrollbar-gutter: stable` so content never shoves sideways when the bar appears. No
  `::-webkit-scrollbar` pseudo-bars, no scrollbar library. Wide content (a table, a code block)
  scrolls inside its own overflow frame; the body never scrolls sideways.
- Tables right-align money, left-align text, and never centre anything.
- **A table row is a number, not its tallest cell** (UI polish round 2, K-20 and K-23, D137). A
  text row is 36px in Komfortabel and 32px in Kompakt (`--t-row-h`), the head row 32px in both
  (`--t-row-head-h`), a cell's inline padding 16px or 8px (`--t-cell-pad-x`) over the block padding
  `--t-row-pad-y`. A cell never holds a control taller than its row: row actions are small buttons or
  one overflow. The head is 12px/500 in `--t-text-dim`, sentence case, and right-aligned over a money
  column like the figures under it; 600 is kept for the leading cell of a row, in `--t-text`.
  Measured before this: nineteen first-row heights between 37.5 and 108.5px, because the row
  followed its tallest control, and Kompakt reached half the tables.
- **One panel treatment**, deliberately dull: `--t-bg-elev` on the `--t-bg` page, `--t-radius-card`
  corners (14px; `--t-radius-md` before D214). Depth comes from the background step, spacing and, since
  D214 round 2 (owner, 20.11.2026), ONE soft edge: `--t-shadow-card`, a 1px to 2px shadow plus a hairline
  ring, defined in both themes and dropped by `appearance.card_depth = flat`. No shadow stacks, no blur, no
  translucency, and no default border: the hairline is earned, not issued (the ring is part of the edge, so a
  card still has no border to colour; its transparent border stays the focus cue's edge).
- Elevation is a **two-step scale**, not a continuum: the page is `--t-bg`, a panel on it is
  `--t-bg-elev` with the card edge (`--t-shadow-card`, D214), a header strip inside a panel is `--t-bg-soft`.
  The card edge is not a third step: it is the same step, drawn so a card reads as lifted off the page. If a design needs a third step,
  the layout is doing too much, not the palette too little.
- **One overlay tier** (UI polish round 2, K-28, D137). An overlay (popover, menu, listbox,
  palette, dialog, drawer) is not a third elevation step: it is `--t-bg-elev`, one hairline
  (`--t-border`), one shadow (`--t-shadow-overlay`), a radius by role (tooltip `--t-radius-sm`,
  popover and menu `--t-radius-md`, dialog and drawer `--t-radius-lg`), and behind a modal one
  scrim, `--t-scrim`. The stacking order is tokens too, and a `z-index` is one of them, `auto` or
  `0`: `--t-z-raised` 1 < `--t-z-sticky` 2 < `--t-z-notice` 20 < `--t-z-popover` 30 < `--t-z-menu` 40 < `--t-z-rail`
  60 < `--t-z-overlay` 1000 < `--t-z-palette` 1100 < `--t-z-listbox` 3000. The palette and the
  feedback dialog sit above a drawer, because Cmd+K and "Diesen Fehler melden" must work from
  inside one (the palette used to open under the drawer's scrim and take keystrokes invisibly); the
  Select listbox tops the stack because it opens from inside any of them.
- **One overlay layer.** A floating surface (menu, list, popover, card, tooltip) always renders in the
  overlay layer, a portal on `document.body` fixed to its trigger, never inside the container that opens
  it; `app/src/floating-overlay-convention.test.ts` enforces it.

## Navigation and information architecture

- **Active nav is a tinted pill.** The selected item gets a soft accent-tint fill
  (`--t-accent-soft`), accent text and icon, and `aria-current`. Hover is a neutral background step
  (`--t-bg-soft`), never an underline. The left accent bar is retired; do not bring it back.
- **One rail rhythm** (owner decision, UI polish round 2 A4, 23.09.2026; pitch set by D138,
  24.09.2026). Every row in the rail, a leaf at any level, a group heading, a nested parent, the
  Favoriten header and a Favoriten row, is the same 28px band with a 2px gap, a 30px pitch, and the
  same inline inset, in both densities; the search field and the workspace switcher span the same
  column the rows' pills span. The 28px band is the rail's stated exception to the D116 32px dense
  floor and to the 8-pt grid (see Tap targets); A4 first set it at 32px (a 34px pitch), and the owner
  found that too loose (D138, option B of the rail density picker). Hierarchy is carried by type
  (leaf 14px; the group label is a per-person setting since D178, default since D201 14px/500 with a
  group icon, alternatives 14px/600 in `--t-text` with no group icon or the K-23 12px/500 label in
  `--t-text-dim`), and by place: since D222 an open group's pages are indented so their icons stand
  under the group's word (`nav.group_cue = indent`; a fine line, a faint tint and D201's flush rows stay
  values), never by a second row height. A count of what waits is a plain dim figure at the row's end,
  the engine's per page (`attention_summary.routes[]`), never a box on the word (D222). Every row carries its
  icon, a nested page included (D201). A
  control inside a row (the 24px pin star, a count badge) never grows the row: the band is the row's
  natural height (a 20px line, 3px padding, a transparent 1px border) held by its `min-height`, and
  the star takes a negative block margin to stay out of the height calculation while keeping its
  24px hit area. The "tighter lane" of round 1 survives as spacing, not as a second rhythm: no
  divider, no margin, and the Favoriten header to its first row and the lane to the tree are each
  ONE row step (the 2px gap), no extra whitespace. Hover stays the soft fill, never an underline.
  Measured before A4: leaves 40px, group rows 32, parents 34, the Favoriten header a 37px paragraph
  with 14px UA margins, four rhythms in one column.
- **The rail chrome has a budget** (UI polish round 2, K-01, D137; amended by D201, 15.11.2026). The
  head is one row, the wordmark and the visible expand and collapse toggle side by side, with the
  search field under it; the tagline lives on the website, not in the rail. **Amended by D216 (20.11.2026): the
  footer is TWO rows, the icon buttons on one row and the company name in full on its own line at the very bottom,
  never cut (`nav.footer_layout`, `stacked` default; `row` keeps the one-row footer below).** The one-row footer
  (amended 16.11.2026): the company as plain text (a switcher only with 2 or more workspaces), then the
  build status as a single dot with its words on hover (never colour alone: the words ride its accessible
  name) and the icon buttons (feedback and the settings gear, each naming itself on hover and focus; D210
  moved light or dark into the dot's menu beside the density, so the company's name keeps its room), with
  "Umgebungen verwalten" as the first row of the environment menu. The budget is measured, not
  asserted: at 1440x900 with one group open, the tree does not scroll, and since D138 (the 30px
  pitch) neither does it at 1280x800 with no favourites pinned. Measured before it, head and
  footer took 320 of 900px and an open group made the tree scroll on every laptop; a two-row footer
  still scrolled by about 33px. An element that would break the budget moves into a menu.
- **The rail is a real tree, and the tree is why the rail never scrolls** (D118 A1). Headed groups
  AND nested parents collapse; everything collapsible DEFAULTS TO COLLAPSED, so a fresh workspace
  shows roughly fifteen rows that fit without a scrollbar. A group header or parent carries no route
  of its OWN, so it adds no anchor to the rail and the count of anchors stays equal to the count of
  destinations. Its chevron toggles expand/collapse, and (D201, owner pick A, replacing D135's "land
  on the first child") clicking the header itself opens the node's OVERVIEW page and expands it: one
  shared surface (`GroupOverview`, at `/area/<navId>`) shows every page of the group or parent as a
  tile (icon, name, a short state where one is cheap) under a live search, and on its own open
  overview a second click folds the node. While an overview is open its header carries the one
  `aria-current="page"` and the active pill; a deep link to an overview opens its node. A group opens
  and closes with the Arrive and leave height (`grid-template-rows` 0fr to 1fr), its rows mounted and
  `inert` while closed. Groups stay open until the person closes them (D211, `nav.group_open`, default
  `many`): opening Einkauf leaves Verkauf open. The alternative `one` is D135's accordion, where opening
  one top-level group collapses its siblings; nested parents keep their own independent expand state.
- **The tree is a WAI-ARIA treeview, not a styled list.** `role="tree"`, `role="treeitem"` with
  `aria-expanded` on collapsibles and `aria-current="page"` on the active leaf, `role="group"` child
  lists linked by `aria-owns`, ROVING TABINDEX (one Tab stop), and the full APG keyboard model:
  Up/Down over visible rows, Right expands or steps in, Left collapses or steps out, Home/End,
  Enter/Space activates or toggles. Verified with jest-axe in both themes.
- **Deep links auto-expand; deliberate toggles persist** (D118 A1). A collapsed group never hides
  the active route: the ancestors of the active leaf auto-expand. What is stored per user (and per
  workspace) is the user's explicit toggle OVERRIDES, not the whole expanded set, so visiting a
  group does not pin it open and the default-collapsed rhythm survives. Storage failure is silent:
  a rail that cannot remember its open groups still navigates.
- **The taxonomy is authored once, in one shared vocabulary** (D118 A2, cut by D210): two daily
  rows on top (Übersicht, Pendenzen), then five areas (Bank, Verkauf, Einkauf, Buchhaltung,
  Stammdaten), seven rows in all; Lager and Anlagen are nested parents. The Einstellungen are a gear
  in the footer, never a group, and the compact menu (`nav.menu_scope`) leaves the rare modules out
  until the person asks for all areas. A page leaves the tree only to a door that still reaches it
  (the palette, the settings page, Pendenzen). Documentation, support and
  the agent all speak this one taxonomy. It is the default and the reset target: since D178 each
  person may reorder groups and items, move items between groups and hide them in their own view
  ("Menü anpassen", pointer drag AND keyboard move buttons), and "Zurücksetzen" restores it.
  Documentation and the agent keep naming pages by the canonical path.
- **The Favoriten lane sits ABOVE the canonical tree** (D118 A3; since D178 the personal menu order
  is the rail's second personal surface). It renders only when non-empty, and it and the menu each
  fold under their own header. Since D222 the Favoriten title shows by default and the section folds
  to one row of its icons, names on hover (`nav.favourites_view = fold`); the menu itself carries no
  title (`nav.section_headers = favourites`). A favourite row sits flush with the tree's leaves: no column is
  reserved for the drag grip, which takes the icon's place on hover. By default (D178, each a
  per-person setting) a favourite shows its page's icon and a filled star at its right edge, and when
  a pinned page is open only the favourite row lights; the alternatives are a star in place of the
  icon or the icon alone, and lighting the menu row only, or both with the menu row in accent ink and
  no fill. Pins are per user per workspace; a pin is a pointer to
  a catalog surface, and the canonical tree below stays fixed. Reorder is pointer drag AND
  keyboard move-up/move-down buttons, and the buttons are MANDATORY (WCAG 2.5.7 requires a
  single-pointer, non-dragging alternative to every drag); the drag grip is pointer-only and hidden
  from assistive tech so there is exactly one keyboard reorder path. A per-user alias exists on
  favourites ONLY, and the canonical name always survives as the row's tooltip and as the tree's
  label: one shared vocabulary below, one personal lane on top.
- **The rail is resizable by a hand-rolled splitter, never a resize library** (D118 A4, bound by
  the dependency law below). It is the WAI-ARIA window splitter: a focusable `role="separator"`
  reporting the width via `aria-value*` and `aria-controls`, resizable by pointer and by keyboard
  (arrow steps, Home/End to the bounds, Enter to collapse/restore). The range is 200-400px,
  double-click resets to 240px, and dragging well below the minimum snaps to a 56px icon rail.
  Collapsing keeps the stored width so expanding restores it; width and collapsed state persist per
  user per workspace. A keyboard arrow can never collapse the rail by accident: collapse is the
  deliberate Enter action.
- **The icon rail's flyouts are disclosures, never dialogs.** A flyout is a positioned `div` with
  `role="group"` and an accessible name, opened by hover or focus, closed by Escape with focus
  returned to its trigger; the active surface carries `aria-current`, never colour alone. A group's
  flyout leads with its Bereichsübersicht (D201).
- **The rail never scrolls sideways** (D201). Its band and the icon strip take `overflow-x: hidden`; the
  thin native scrollbar is transparent at rest and shows while the pointer is on the rail or focus is
  inside it, never a `::-webkit-scrollbar` pseudo-bar.
- **Navigate without closing.** Moving between peer surfaces never requires a modal round-trip.
  If reaching a sibling means dismissing something first, the structure is wrong.

## Agent-native surfaces

TILL's thesis is that humans and agents drive the identical verbs. The chrome states that thesis
rather than contradicting it (D118 C1-C4):

- **One omnibox** (D118 C1). The Cmd/Ctrl+K palette is the single overlay for going somewhere,
  finding something and doing something, and it carries a "Frag den Agenten" tail row that routes
  free text to `agent_ask` and opens the answer on the Agent page (`/agent?session=`, D167). The ask row appears only with a query,
  is scored zero so it is never the auto-selected default over a real command, and a failed ask
  stays IN the palette so the operator sees why nothing happened. One input, two lanes; never a
  second agent input beside the palette.
- **Palette actions are a drift-tested projection of the verb registry, never a hand list**
  (D118 C2). The palette runs the same `ActionDef[]` the MCP `tools/list` and the REST route table
  resolve, generated into JSON and held equal to the live registry by a drift test: structural
  human/agent parity, not parity by review. Ranking is the hand-rolled cmdk-tier scorer (exact >
  prefix > word-boundary prefix > substring > subsequence), diacritics folded so "ubersicht" finds
  "Übersicht"; the library itself is not taken (see the dependency law).
- **Provenance is a quiet line on detail views, and nowhere else** (D118 C3). Who acted (a member
  seat, or the agent named IN WORDS, never signalled by colour alone), by what act, when, and a
  link into the A35 trace rendered only when a trace exists. Neutral ink, a calm glyph, never a
  coloured badge; list rows stay unmarked, because a glyph column on every row is a wall of noise
  no one reads.
- **Approval is tiered, and the sentence is shared** (D118 C4). The risk ladder is
  read < draft < post < statutory filing. A read never confirms; a draft waits asynchronously in
  the Vorschläge queue; the top two tiers ALWAYS take a synchronous human confirmation before the
  write leaves the surface. That rule is a floor, never a ceiling, and blanket confirmation on
  everything is banned because it trains blind clicking. Every governed confirm renders the ONE
  consequence sentence from the engine's catalogue (`src/core/agent/consequences.ts`, D156): the
  verb's own entry, else its family's, in EN and de-CH. The Studio reads the generated projection,
  MCP reads the same entry (English in the tool description, both languages in `_meta`), and
  `test/agent/consequence-parity.test.mjs` holds them byte-identical, so a human confirming a write,
  an approver clearing an agent's draft of it, and the agent itself read the same sentence. A verb
  with no engine sentence gets none invented in the Studio.
  **Where the sentence sits (D152, owner, 01.10.2026):** beside a money commit on a working surface
  (Buchen in the composer, Buchen on a bank line), the sentence is the tooltip of an (i) button next
  to the commit, and the commit carries `aria-describedby` to it, so a screen reader hears it on the
  button and a pointer finds it on hover or focus. It is the same string, never shortened or
  reworded; only its resting visibility changed. A confirm dialog still renders it in full.

## Interaction

- **No dead ends.** Every state offers a next action: an error offers retry, an empty filter
  result offers clear-filter, an empty list offers create, a result row opens. An error with no
  way out, or a figure you cannot open, is a defect.
- **Real tooltips.** `aria-describedby`, reachable by focus and by hover, dismissible, and never
  the `title` attribute. Icon-only controls carry an `aria-label`.
- **Progressive disclosure and help.** Every key field has an in-place explainer. A contextual
  help article (help drawer or panel) is reachable from each surface. When a humanized label
  replaces a machine key, the raw key survives as the tooltip.
- **Humanize machine labels.** No raw snake_case or enum value ever reaches the screen. And plain
  language only: no coined internal jargon. A label a user needs the team to explain has failed.
- **Primary action where the eye expects.** One obvious primary action per surface, in the
  surface header's action slot at its natural width, never a bar across the page; secondary and
  overflow actions sit to its left.
- **One button ladder** (UI polish round 2, K-08, D137). Primary (`.btn--primary`, solid, at most
  one per surface), secondary (`.btn--secondary`, an edge, the default), ghost (`.btn--ghost`,
  text), and danger (`.btn--danger`) only inside an overflow or a confirm. The tinted `.btn--accent`
  has exactly one role: the commit of a money write (Buchen, Zahlen, Ausstellen), always followed by
  the C4 confirmation; never a header action and never an export.
- **Brass only where something posts or issues** (D257 item 7, owner, 30.11.2026). The one primary of a
  surface header creates a record, opens a form or writes a file, so it is outlined (the page ground,
  an ink edge, ink text), never the accent fill: Neuer Kontakt, Neuer Artikel, an export. One rule in
  `SurfaceHeader.css`, held by `test/style/brass-posts-only.test.mjs`; the person preference
  `appearance.header_primary = filled` brings the fill back. A ranked bar takes the money's direction
  (`RankBars` `tone`), so turnover never reads as brass.
- **"One of N" has three primitives, and only three** (K-11, D137). Sixteen class families with
  thirteen heights did the same job before this. `Tabs` switches the views of one record or one
  surface (`role="tablist"`, the accent-soft pill with accent ink on the selected tab; D154 makes the
  selected tab the neutral raise, see "Surface hierarchy", and the surfaces take it in the E-step).
  `Segmented` switches between two to five sibling values (a period, month or year, list or
  board: `role="radiogroup"`, 32px, equal segments, arrow keys), and its selected segment is the
  neutral raise named under Accent discipline, never the accent; six options or more is a Select.
  `FilterChips` toggles several facets at once (`aria-pressed`, `--t-radius-full`; a selected chip is
  the accent-soft pill with accent ink, because a chosen facet is a selected item). A list of reports
  down the side is vertical `Tabs` or a list row, not a fourth family.
- **A drawer closes the way a macOS sheet does** (K-32, D137). In a drawer, "Abbrechen" and the one
  primary action sit labelled at the bottom right in a fixed footer that stays in view while the
  body scrolls, and the close X sits top right. Glyph-only save and cancel at the top right belong
  to inline editors that have no footer. (The law used to say glyph-only top right for every
  drawer; every drawer in the Studio already did the footer, and a Treuhänder reads "Speichern"
  faster than a check mark.) **Amended by D154:** the labelled "Abbrechen" leaves the footer. The X
  and Escape close the drawer, and the footer carries only the one primary action and its (i); see
  "Surface hierarchy". Drawers take this as their cluster migrates in the E-step.
- **Minimalism is the default.** Relabel, remove, merge, and reorder before adding anything. A new
  screen carries a high bar.
- **Forgiveness.** Destructive actions take a deliberate act: a confirm or an undo. Delete sits
  behind an overflow, never as a top-level button beside save.
- **Danger fills use `--t-on-danger` for their text and icon**, never a borrowed `--t-on-accent`.
  The two are equal by coincidence in one theme and declared separately on purpose.

## Cognitive load (D152, 01.10.2026)

The owner's words for the bank band (D143) became the rule for every working surface: "reduce to
max", "the number is enough". These seven rules are what that means in practice. They were measured on
the Neue Buchung composer and the Bankzeilen queue before they were written down, and a surface that
breaks one needs a reason a reviewer would accept, not a preference.

1. **Infer before asking.** What TILL already knows, TILL fills in, as a visible and editable value:
   the account's default MWST code, the balancing amount on the last line, the VAT leg of a taxed
   line. An empty control that the system could have filled is load handed to the user.
2. **A control appears only where it can apply.** Kostenstelle only on an account that allows one
   (`costCenterAllowed`), MWST only where a tax code is possible (an Erfolgskonto or an asset account
   12xx or 14xx to 17xx (Vorräte and Anlagevermögen), never a VAT or bank account), a filter only when
   it would change the list (a facet whose count is 0 or equals the total is hidden). Nothing hidden
   ever carries a value.
3. **One action, one place.** No action appears twice on a surface (a bank line's Buchen steps out of
   its row while the Details panel beside the table shows that line's Buchen). **Amended by D177:** a
   commit that cannot act yet stays in its place, DISABLED and saying why: Buchen on every open bank
   line, `aria-disabled` so it stays focusable, its reason in a few words on its tooltip ("Konto
   wählen", "Rest wäre 0.00", "Konto fehlt"). A disabled Buchen reads plainly as not available: the
   faint ink, no fill, a dashed hairline and the not-allowed cursor, never the look of an enabled
   secondary. A row whose button comes and goes made the column jump and hid what was missing.
4. **Words on demand.** Explanations, equations and "next step" sentences live behind an (i) as a
   hover and focus card. The working surface carries values and a one-line state. A derived figure
   is said in one line ("davon MWST 8.07 auf 1170 · netto 99.63"), not repeated as a table of what
   the fields above already show.
5. **A list never opens itself.** Selecting is the user's act; nothing is pre-selected on load
   (a deep link is the user's act too, carried as `?focus=<id>` and dropped from the URL once the
   user selects something else). A resting selection adds at most one line of context under
   its row. An editor the user opens on purpose may be as tall as it needs. Nothing is pre-ticked
   either: a box that commits money (a payment run, a bulk approval) is ticked by the user, and a
   suggestion is said as a line ("Vorschlag: 1 Zahlung fällig · auswählen"), never as a ticked box.
6. **Chrome never cuts content.** The sticky surface header is flush with the scroll edge, so
   nothing scrolls visibly above it, and its bottom hairline appears only once content passes under
   it.

7. **Reduce to max (owner, 09.11.2026, D186).** Icons wherever an icon can carry the act, their words on
   hover or focus only. No helper sentence, caption or badge that a person does not need to act ("neu",
   "Ein, aus, Vergleich und Verlauf je Kennzahl", an agent note): if a line explains a control, it goes.
   Settings live on their own screen, never as a panel under the content they configure. A dropdown opens
   BELOW its trigger and never covers the chosen option (the shared `Select`; a native `<select>`, whose
   macOS popup covers it, is not used). Configurable, yes; on the settings screen, one control per choice.

**Three rules learnt from the critics (D153, 04.10.2026).** The D152 follow-up pass took the rules to
thirteen more surfaces; independent critics found the same three defects on several branches, so they
are rules now, not review comments:

- **One glyph per line.** A one-line state carries exactly one status glyph (check, warn or error)
  with its words; a second fact on the same line is said in words, never with a second glyph
  ("✓ Keine Differenz ⚠" reads as a contradiction). The glyph's accessible name is its own fact.
- **A workspace switch resets the surface.** A surface does not remount on a switch, so anything it
  holds (a selection, a draft, a dialog, a refusal, a "done in this session" flag) is reset when the
  workspace changes, and an answer that started under the old workspace or was overtaken by a newer
  read is dropped. A session flag is keyed by workspace and object, never by object alone.
- **One idempotency key per act.** A key minted per object (`approve:<ws>:<entry>`) replays the stored
  answer after the state has moved back (approve, flag, approve again), so the user is told "done"
  while nothing happened. The Studio mints a key when the user acts and reuses it only to retry that
  same act.

**The measured budgets** (1280x800, Komfortabel; re-measure when a surface changes):

| Surface | Before D152 | Budget |
|---|---|---|
| Neue Buchung, a simple expense with MWST | 18 inputs, 3 lines, Vorsteuer typed by hand | 7 inputs or fewer, 1 Buchungssatz, VAT leg derived |
| Bankzeilen, open lines fully visible | 1 | 10 or more |
| Bankzeilen, words above the first line | 81 | 20 or fewer |
| Bankzeilen, height of the selected line | 358px | 80px or less at rest |
| Any surface, content visible above the sticky header | a 24px strip (64px on mobile) | none |

## Ruhig 3 (D154, 07.10.2026)

The owner asked for the whole Studio to be "minimalistic, Apple-style, intuitive and clear, with as
little text as possible, icons with a hover label where necessary, low cognitive load". The Ruhig 3
artifact tried three directions on Bank, Journal, Kreditoren and MWST, and the owner chose C (a
closed icon vocabulary plus one surface layer) with an opaque header. On those four surfaces C cut
the visible words from 435 to 181 and the boxed elements from 31 to 1. The three sections below are
the law it sets. The system (`app/src/components/icons`, `IconButton`, the guard
`test/style/icon-vocabulary-guard.test.mjs`) exists now; the surfaces adopt it cluster by cluster
(the E-step), and the guard's baselines only go down.

### Icon vocabulary

Thirty-six glyphs may stand alone on a button, and no others: D154's twelve, the five D177 added
for the bank line (16.10.2026), the five D180 added for arranging the Übersicht in place (24.10.2026),
A41.5's Freigeben on the bank inbox row (owner, D184 point 7, 07.11.2026), D186's Vergleichen and
Verlauf for the key figures (owner, 09.11.2026), the eight of the Ruhig sweep (owner, D187,
09.11.2026), Ablehnen for the agent's Vorschlag (owner, D197, 12.11.2026) and the settings row's Auf
Standard zurück and Änderungen (owner, the Einstellungen redesign, 18.11.2026), and Vorherige, Nächste
and Frist for the MWST screen (owner, D272, 12.12.2026). Each means one thing everywhere, and its name is the button's
accessible name and the first line of its tooltip.

| Glyph | Name | Means | Where |
|---|---|---|---|
| pencil | Bearbeiten | Change this value or draft in place | Drafts and master records. Never a posted entry: its correction is Stornieren, under Mehr |
| paperclip | Anhängen | Attach a Beleg (PDF, photo) | Once attached, the slot shows Öffnen |
| speech bubble | Kommentieren | Add a note to the object | Detail headers; on dense rows it sits under Mehr |
| flag | Markieren | Mark for follow-up or for the payment run | Rows. The marked state has its own accessible name ("markiert"), never colour alone |
| two squares | Kopieren | Duplicate as a new draft | Always yields a draft, never a posted state |
| arrow into tray | Herunterladen | Get a file: CSV, PDF, eCH-0217, a statement | Headers. The tooltip names the file |
| arrow out of a box | Öffnen | Go to the linked object or an outside place | An outside place says so ("neues Fenster") |
| magnifier | Suchen | Search within this surface | Headers. Cmd+K stays the global search |
| three falling lines | Filter | Facets of this list | Headers. An active filter shows its count; "Filter zurücksetzen" stays a word |
| three dots | Mehr | Rare actions and every destructive one | Always. Stornieren, Ignorieren and Löschen live only here |
| cross | Schliessen | Close a drawer or dialog | Top right. Escape is its twin |
| i in a circle | Info | Words on demand: an explanation, a consequence sentence | Beside a commit, the commit carries `aria-describedby` to it |
| a line forking in two | Aufteilen | Split one amount over several accounts | Bank line details (D177) |
| two chain links | Abgleichen | Tie a line to an entry already on the books | Bank line details (D177) |
| outline star | Als Regel speichern | Save how this line books as a Buchungsregel | Bank line details (D177). It books nothing |
| small cross | Ignorieren | Take a bank line out of the inbox without booking it | The bank row's right edge (D177 point 5): the one destructive glyph, because the status line undoes it in one click |
| minus in a ring | Position entfernen | Take a position out of a draft (a split's position) | Draft rows (D177). Never a posted record: its correction is Stornieren. A minus, never a cross: on the bank line × means Ignorieren only (D177 final judge) |
| two sliders | Anpassen | Open the arrangement of this surface for editing, in place | The surface header (D180). Pressed again, as Fertig, it closes the mode; Escape is its twin |
| check | Fertig | Close an arrangement, or confirm a short name entry | Anpassen's pressed state, and the confirm of a one-field name entry such as naming a view (D180); on an open settings question (A41 ask-first) it takes TILL's suggested value, named "Vorschlag übernehmen" (Einstellungen redesign, 18.11.2026). Never a money commit or a posted record |
| eye struck through | Ausblenden | Take an item off the page; it keeps its place | An item in edit mode (D180). The item stays in its slot as a faded ghost until Fertig |
| open eye | Einblenden | Put a hidden item back where it was | A ghost in edit mode (D180) |
| arrows between two edges | Grösse ändern | Make an item wider or narrower, or choose its size | An item in edit mode (D180): a card toggles half and full width; the bank item opens Kachel, Karte oben, Schmale Leiste |
| two columns, short then tall | Vergleichen | Choose what a key figure is compared with | The key-figure settings (D186): opens Wie die Seite, Vorjahr, Vorperiode, Kein Vergleich, as a menu below it |
| a rising line | Verlauf | Show or hide a key figure's twelve-month line | The key-figure settings (D186), pressed while the line shows |
| check in a ring | Freigeben | Book a bank line as its row shows it, or approve the agent's Vorschlag | The bank inbox row (A41.5, the owner's ruling D184 point 7), and the agent's Vorschlag on the Vorschläge screen and the Pendenzen row (D197): the one money commit that may be a glyph alone, because the row's own columns say what it books and how sure TILL is, its name says "Buchen" or "Vorschlag freigeben", and Stornieren undoes it. Never Fertig's bare check |
| plus in a ring | Hinzufügen | Add a row or a position inside a form | Forms with repeating rows (D187). Never a surface's main create action: "Neue Buchung" keeps its word |
| arrow into a page | Importieren | Bring a file in: CSV, camt, a bexio export | Headers (D187). The tooltip names the format |
| clock turning back | Wiederherstellen | Restore a backup or an earlier state | First run and Sicherungen (D187) |
| gear | Einstellungen | The settings of this page | Surface headers (D187). Never the theme's sun |
| two arrows round | Aktualisieren | Fetch again: the bank, the rates | Headers (D187) |
| arrow up beside arrow down | Sortieren | Change the order of a list | List headers (D187) |
| folder | Ordner öffnen | Pick a file or a place on this device | Beside a path field (D187) |
| three joined nodes | Teilen | Send a document to someone | Document headers (D187) |
| a ring with one diagonal stroke | Ablehnen | Decline the agent's Vorschlag: it closes unexecuted, with an optional reason | The Vorschläge screen and the Pendenzen Vorschlag row, beside Freigeben (D197). One step asks for the reason, because the engine cannot undo a rejection. Never Schliessen's cross or Ignorieren's small cross |
| a counter-clockwise arrow, no clock face | Auf Standard zurück | Put a setting back to its default | A changed settings row, on hover or focus (Einstellungen redesign, 18.11.2026). Its context names the default ("Standard: System"); the toast offers Rückgängig. Replaces the visible word "Standard" |
| a clock face | Änderungen | Show who changed a setting, from what to what, and when | Every settings row, on hover or focus (Einstellungen redesign, 18.11.2026). Never Verlauf's rising line, which stays the key figures' twelve-month line |
| a chevron pointing up | Vorherige | Go to the previous item of a walk | The MWST receipt panel head, beside Nächste (D272). Its context names the arrow key |
| a chevron pointing down | Nächste | Go to the next item of a walk | The MWST receipt panel head, beside Vorherige (D272). Its context names the arrow key |
| a calendar | Frist | Open a due date to extend it | Beside the MWST due date (D272). The popover holds one date field |

- **The one control is `IconButton`.** It takes a vocabulary key, a required `context` ("Beleg zu
  dieser Buchung"), and nothing else that changes its meaning. The name is its `aria-label`; the
  context is the tooltip's second line and its `aria-describedby`, so a screen reader hears "Anhängen,
  Beleg zu dieser Buchung" and never the name twice. The tooltip opens on a mouse or pen hover (and
  stays while the pointer moves onto it), on keyboard focus and on a 450ms long press on touch, and
  Escape dismisses it wherever focus is. The tap that ends a long press does not act; a keyboard or
  screen-reader click always does. A touch tap opens no bubble, and only a hover-opened bubble takes
  the pointer, so a leftover bubble never catches the next tap.
- **Everything else is an icon plus a word.** A glyph outside the thirty-nine never stands alone; status
  and disclosure glyphs sit beside words or inside a primitive that names itself.
- **Money commits always keep their word:** Buchen, Ausstellen, Zahlung buchen, Periode sperren, and
  the one main action of a surface (Neue Buchung, Rechnung erfassen). The one exception is Freigeben on the bank
  inbox row (D184 point 7) and on the agent's Vorschlag (D197): its accessible name still says "Buchen" or "Vorschlag freigeben", and the
  row's review view and the pick bar keep the worded commit. An irreversible act is never a
  glyph alone, which is why the vocabulary has no "Neu" and no "Löschen". Its one check mark (D180) is
  Fertig: it closes an arrangement whose every change already saved itself, or confirms a one-field
  name entry (naming a view), and it never stands in for Buchen, Ausstellen or any posted record. Where
  it confirms a name entry, `IconButton`'s `name` override says what it does ("Ansicht speichern"), so a
  screen reader never hears a bare "Fertig" for a save; the glyph and its one meaning stay the vocabulary's.
- **Every glyph comes from `app/src/components/icons`:** one grid (24 viewBox, stroke 1.75, round caps,
  `currentColor`), sizes 16, 20 and 24. `test/style/icon-vocabulary-guard.test.mjs` refuses, in the
  JSX it parses (`.tsx` under `app/src`), a new `<svg>` elsewhere, a new `glyphs.tsx`, a new native
  `<button>` whose only content is a glyph (an `<svg>`, a `*Glyph` or an `*Icon` component), and a
  money commit (`data-money-commit`) without words. It does not see `createElement`, a glyph held in
  a variable, an icon-only `role="button"` element or link: those stay review items until the E-step.

### Text budget

Busyness comes from text buttons, labels and boxed controls more than from prose, so those are what
the budget counts: visible words, text buttons, icon buttons and boxes (three or more bordered sides,
or a shadow), at rest and with the main object open, at 1280x800. The C counts are the budget for the
four measured surfaces, and every other surface is held to "no more than today" until its cluster
migrates:

| Surface, at rest | Today: words / text btn / icon btn / boxes | Budget (C) |
|---|---|---|
| Bank | 96 / 20 / 20 / 19 | 61 / 11 / 5 / 0 |
| Journal | 72 / 5 / 1 / 6 | 52 / 3 / 2 / 0 |
| Kreditoren | 127 / 3 / 7 / 3 | 38 / 1 / 4 / 0 |
| MWST | 140 / 3 / 6 / 3 | 30 / 10 / 6 / 1 |

- **Words go to the Info glyph, not away.** A sentence that explains is an (i) card (D152 rule 4);
  a word that names an act stays when the act moves money or is rare enough that nobody would learn
  its glyph (tabs, segments, "Konto wählen").
- **The budget is measured, not argued.** The rendered audit (`docs/planning/handoff-2026-10-07/
  tools/audit2.cjs`) counts all 75 surfaces before and after each cluster; the F-step publishes the
  numbers and turns them into a per-surface-type ratchet. Until then the icon guard is the automated
  half.

### Surface hierarchy

- **One surface layer.** Group by whitespace and alignment, not by cards and borders. A border is
  there for a role (a table's row rule, an input's edge, an overlay's boundary), never to make a box.
- **An opaque sticky header** with the hairline that appears on scroll (D152 rule 6). No translucency
  and no blur: glass stays on the forbidden list.
- **One display step for the key figure.** The surface's one headline figure takes `--t-font-display`
  (32/40, weight 600), and a surface title may go up to `--t-font-3xl` (28/34). Nothing else uses them.
- **A selected tab is neutral:** the `--t-bg-soft` raise in ink, like a selected `Segmented`. Brass
  marks only focus, the selected row and the money commit.
- **Drawers close by X and Escape.** No labelled "Abbrechen"; the footer holds the one primary action
  and its (i). Rare drawer actions (Als Entwurf sichern, Aufteilen, Referenz) move under Mehr.
- **A pressed toggle is a filled glyph, never a box** (D208): no border, no background behind a pressed icon;
  the outline star pressed is the filled star. A row hint is one glyph without a word, its words on hover and in
  the accessible name (the missing Beleg is the paperclip in `--t-warn`).
- **An open row is one line** (D208): its values (booking text, account, MWST) carry no visible labels, their names
  are the tooltip and the accessible name, and the glyphs and the commit sit on the right of that same line.
- **Row actions appear on hover or focus-within**, always on the selected row, and always on touch
  (`@media (hover: none)`), so a touch user never meets a hidden control.

**Grounding.** Apple's Human Interface Guidelines ask that each toolbar item's purpose be clear from a
simple symbol, a short verb label or both, and show a brief help tag when the pointer rests on a
button ([Toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars),
[Buttons](https://developer.apple.com/design/human-interface-guidelines/buttons)). Material 3 sizes an
icon button's target at 48dp and pairs it with a tooltip for accessibility
([IconButton](https://developer.android.com/reference/kotlin/androidx/compose/material3/IconButton.composable)).
GitHub's Primer makes the icon button's label both the tooltip and the accessible name, with a
separate description for context, which is the `name` plus `context` split above
([IconButton](https://primer.style/components/icon-button)). WCAG 2.2 SC 1.4.13 requires content shown
on hover or focus to be dismissible, hoverable and persistent
([Understanding 1.4.13](https://www.w3.org/WAI/WCAG22/Understanding/content-on-hover-or-focus)). And
since few icons are universal, the vocabulary is closed and small, learnt through one meaning each,
and every act that moves money or cannot be undone keeps its word.

## The Ruhig sweep (D187, 09.11.2026)

The owner's picks for carrying Ruhig 3 to every page. They are patterns a surface follows, not taste.

### Form and heading rhythm

| Between | px |
|---|---|
| A label and its field | 4 |
| A field and its hint | 4 |
| A field and the next field | 16 |
| The last field and the buttons | 24 |
| Two buttons | 16 |
| A section and the heading below it | 32 |
| A heading and its first field | 8 |
| A panel's inner padding | 24 |

- **Proximity is the rule behind the numbers:** the space above a heading is at least twice the space
  below it, so a heading always belongs to what follows. A button never touches a field.
- The rhythm lives in the shared classes (`.form-stack`, `.form-row`, `.form-actions`, `.field-hint`)
  and the `Field` component; a surface does not restate it in pixels.
- **One label style:** 13/18, weight 500, `--t-text-dim`, sentence case, above its field.

### The one main act, then icons

- **A surface leads with its one main act** (a field and its button, the list, the figure) and puts
  the rarer acts in a row of icons below or beside it, each named on hover, each opening its small form
  in place. The first run is the model: the company-name field with "Anlegen", then Backup
  wiederherstellen, Datei öffnen and Demo ansehen as icons.
- **Explanations live behind one (i).** A page shows its title and at most one short line; what TILL
  found, what stays on the device, technical notes and how-to hints are Info cards (D152 rule 4).
- **No helper captions nobody needs, and no "neu" badges.**

### The collapsed menu

- After a short rest (about 150 ms) on the icon strip, the strip slides open over the page and folds back
  when the pointer leaves; a quick pass does nothing. The page under it never moves. **It opens in place**
  (D214 M1, 20.11.2026): the same icons in the same rows, order and heights, the same divider after the
  favourites, the same head; only a label column slides in beside them, and a group still discloses its pages
  in its flyout. The pinned expanded menu is a different state and keeps its tree.
- Before a ledger exists the strip is dimmed and says "Zuerst ein Hauptbuch einrichten" on hover.

### Lists

- The title with its count, then the icons (Suchen opens its field in place, Filter carries the count
  of what is on, Info), then the one primary action in words.
- Row actions appear on hover or focus, always on the selected row and always on touch.
- A status is a glyph and a word, never a word in a box.
- Columns sort and filter in their heads, the same way in every list ("Sorting and filtering a list", D262).

### Dropdowns

- **A dropdown opens below its trigger and never covers the chosen option.** The shared `Select` is the
  one dropdown; a native `<select>` (the macOS popup that lays the list over the field) does not appear
  in the Studio. It flips up only when there is no room below.

### The seven screen types (second round, D187 points 7 to 13)

Every page is one of these types and follows its picked pattern. The shared component named in
brackets is the only way to build it.

| Type | Pattern | Built with |
|---|---|---|
| List | Title with count; search, then active filters as removable chips and "+ Filter"; one primary action in words; row actions appear on hover (always on touch) | `SurfaceHeader count`, `FilterBar facets`, `DataTable rowActions` |
| Create and edit | A sheet from the right, the list stays in view; fields sized to what they hold, side by side where they belong together, small group headings; one primary in the footer | `DetailDrawer`, `Field size`, `.form-line` |
| Adding small things | One row above the table, fields side by side; a value in a row changes through its pencil on hover | `.form-line`, `.row-reveal` |
| Settings | One column of rows under small group headings; one visible line per setting, at least 40px tall: the label (ellipsis) with its description on hover and focus, a 6px dim dot after it while changed, Auf Standard zurück and Änderungen as icons on hover or focus, the control in one fixed 240px column on the right (Segmented and Select exactly 240px, a Segmented only while every option label fits its share uncut in both locales, else the Select: an option text is never cut; a number field 72px with its unit before it, a switch at the right edge). A protected (human-only) row carries no padlock, its tooltip says it; the padlock stays only for a missing permission. An open question (A41) is the dot in the warn ink with its words on the label's tooltip and Vorschlag übernehmen on hover, never a line under the row. At phone width a label wraps to two lines | `SettingGroup`, `SettingRow` |
| Reports and export | A sticky bar: title, what and format, the one action; under it the period and filters; the result beneath; statutory lines visible | `SurfaceHeader actions` and `toolbar` |
| Work through items | One list; a row opens in place to show its detail | `DataTable expand` |
| Notices | Folded into one "N Hinweise" chip beside the title; money and filing warnings stay beside their button | `SurfaceHeader hints` |

A field is never wider than what it holds: `Field size` is `code`, `date`, `amount`, `short`, `name`
(the default) or `full` (a text area or a long address only).

## The calm Studio (D204, 15.11.2026)

The owner's rules from the shell, Übersicht, Pendenzen, Einstellungen and Umsatz rework (D201 to D203). They bind every
surface, old and new. The audit that measured the rest of the Studio against them is
`docs/planning/studio-rules-audit-2026-11-15.md`.

### Nobody types a reason

- **No mandatory reason field, anywhere.** A change records who did what, when, and with which permission. That is the
  whole audit trail: OR Art. 957a asks for traceable, unalterable books, and the append-only log with actor and time
  gives that. A typed Grund adds friction and no evidence.
- Asking for a reason is a workspace setting (`audit.ask_reason`, default `never`), so a team that wants one can turn it
  on (D172). When it is on, the field is optional and sits after the act, never in front of the button.
- A reason **category** that carries meaning stays (a stock movement type, a provision kind, a machine seal such as
  `vat_filed`). It is a pick from a short list with a default, never free text that blocks the act.

### Change it where you see it

- **A value changes in place and saves on change.** A toggle, a pick or a short value has no Speichern button, no edit
  screen, no modal and no edit mode. A reversible change shows an undo toast instead of a confirm.
- The pencil-on-hover row (`.row-reveal`, the Members role pick) is the pattern; a sheet is for creating a thing or
  editing a thing with many fields, never for one value.
- **Layout is customised in place too.** A card shows its toolbar on hover or focus (hide, size, settings, drag
  handle) and moves by drag and drop; there is no separate edit mode for the Übersicht or any other customisable page
  (D201; D180's mode survives only as the `overview.customize` setting).
- **Picking what is shown happens in a sheet over the live page** (D204). Bringing a hidden card back, choosing the
  columns of a list or the items a page shows opens a side sheet; the page stays visible behind it, and each toggle in
  the sheet shows or hides the thing on the page at once, with the Arrive and leave motion. Never a separate page of
  checkboxes, never a Speichern.

### Find it, then act

- **A long list or a long settings page gets a live search on top** that filters as you type, with a filtered-empty state
  and "Filter zurücksetzen".
- **The global search (Cmd K) finds settings as well as pages and records.** "Bank" offers the Bank page, its accounts
  and the bank settings; a setting hit opens its row in place.
- **Every menu group with sub-items has an overview page**: tiles for its children, its own search on top.
  **Figures first** (D211, owner pick B): a page whose key figure the engine gives (`area_figures`) is a large
  tile, icon and name on top, the figure as a large tabular number and one short line under it: an icon and a
  number, its words on hover and in the accessible name, a warn line in `--t-warn`, never the accent. Every
  other page sits in a compact row of one-line tiles underneath; a failed or absent figure is no figure, never
  a zero. Both grids fill the width at every size, with no half-empty row and no lone tile stretched over the
  page, and a loading figure holds its room. Anpassen arranges the tiles like the Übersicht (move, hide, large
  or small, per person and per area); `overview.area_figures = hidden` gives plain tiles.
- **A page reached by drilling down shows a back chevron** to where the person came from (the `back` slot in
  `SurfaceHeader`, fed by the navigation state).
- **A page links to the settings that govern it** with one settings icon in its header, opening that section.
- **Einstellungen** (D202, redesigned by the owner's pick A, 18.11.2026): ONE page. The search sits top right in the
  header; a slim sticky rail on the left lists the ten areas (icon and name, the sub-headings on hover); the right side
  shows the chosen area's rows, or, while the search has text, every matching setting of every area under its area's
  name. No home of tiles and no text under anything; an area with an open question carries a dot in the rail. Each row
  is one control per setting, saved on change. One search index feeds the settings search and Cmd K, and it reads
  `settings_list` again when the window regains focus and after every write.
- **Figures and the rules that make them** (D203): two tabs, Zahlen (KPIs first, then the events) and Regeln (templates,
  related settings and bank rules, edited in place). Figures come from the books, never from a feed recompute.
- **A page family** (procurement, inventory, fixed assets) gets an overview of tiles; pages that only show another view
  of one record set become a filter or a part of that record's detail (D204).

### What the agent proposes

- On the Übersicht the suggestions are a card in the grid, placed first and wide by default, and it moves, hides and
  resizes like any card (D201). Pendenzen is one list with kind, area and actor filters.
- **A suggestion is acted on where it appears**: one line, the amount, account and date, with Freigeben and Ablehnen in
  the row. Several at once go through a multi-select and one sticky action bar, calling the batch verbs; ids that fail
  stay selected with their cause.
- **Rejecting is one click.** It asks nothing and books nothing.
- The agent may change a setting when the person tells it to, within the permission that person granted. A protected
  (human-only) setting is only ever **proposed** by the agent and approved by a person with one click (D202 reverses
  D183 for proposals, owner 15.11.2026; the agent never applies one itself, never in a batch).

### Calm states and honest buttons

- **Not set up yet is not an error.** A page with no source, no rule or no data shows a calm start with its entry
  actions. A red error is reserved for a real failure and says what happened, why, and the one action that recovers.
- **A primary action is enabled only when it can act.** A bar that commits work (Buchen, Freigeben) appears only when
  there is something to commit. A control that looks live and does nothing is a defect.
- **Without permission the control stays, with a padlock** (D204): the cause shows on hover and focus, never as a
  sentence under the button.
- **The one irreversible act asks for the year, not a reason** (D204): an archive purge is confirmed by typing the year.
- **Plain German in the interface.** Never an English enum value, a setting key or an engine code in a label, a list
  cell or an error. An unknown code falls back to a neutral German line; the code goes to the report.

### The shell

- Icons on every menu row, group headers included; every icon-only control (the theme toggle and the feedback button
  among them) names itself on hover and focus.
- The menu's expand and collapse toggle is visible in the rail head. Groups open with a height animation of about 200 ms
  and do not move under reduced motion.
- The rail footer is ONE row (16.11.2026, amends D201): the company as plain dim text on the left, a switcher
  (button, chevron, menu opening upward) only when the person has 2 or more workspaces; then the build status as a
  single dot (its words, "Live · main", on hover and in its accessible name; a click opens the status menu), the
  feedback, light or dark, and settings icon buttons (D214 M2, amending D210 point 8: the theme glyph sits in the
  footer of BOTH menu states, `nav.theme_toggle = footer`; the status menu keeps its "Dunkles Design" checkbox, and
  `status_menu` keeps D210's footer without the glyph). The company name ends in an ellipsis rather than being cut.
  **Superseded by D216: the name sits in full on its own line under the icon row, in every menu state.**
  No pill borders, no centring. The collapsed strip stacks the dot, feedback and theme. This amends K-01 (D137).
- Content uses the full width. Scrollbars are thin and overlay on hover; nothing scrolls sideways.

### Owner decisions are reviewable and saved

- A UI decision for the owner is one review page with real options and live previews (D46 still scopes which decisions
  go there). The page saves the picks where Claude reads them back (the artifact database) and offers one "Auswahl
  kopieren"; every copied line names page, question and option, never a bare letter.
- Every option on the page has its own comment field, and the page has one general comment; the comments save with
  the picks and travel in the copied text (owner, 20.11.2026).
- Options for a surface the owner refined before start from that approved prototype, found in past sessions and
  artifacts, not only in git.

The owner's picks behind these rules are D201 to D204 in `DECISIONS.md`.

## The fitted Studio (D214, 20.11.2026)

The owner's picks from the 2026-11 audit (`docs/planning/ux-audit-2026-11-uebersicht-bank-pendenzen-einstellungen.md`),
written as rules a surface follows so every page can be brought to the same look. Each rule names its setting and
default (D172: every other option the owner saw stays a value). **Built** marks what branch `claude/uebersicht-d214`
built; **follows** marks what waits for D212 (phases A and B change the shared row, Bank, Pendenzen and the
Einstellungen). A follows rule is still the law for new work; the current state is not yet the law everywhere.

### Cards fit their content

- **No item stretches to its row's height.** A card is as tall as what it shows (`overview.item_height`, `content`
  default; `row` keeps D178 B5's equal rows). Built: the Übersicht.
- **A block that sits among cards is a card too.** One treatment per page: the Vorschläge on the Übersicht take the
  tile ground, the card radius and edge, and the full width of their track (`overview.suggestions_frame`, `card`
  default; `none` keeps D208's frameless look). Built: the Übersicht.
- **The frameless list is for a page that IS the list** (Pendenzen). There the rows sit on the page ground.
- The Übersicht's layout is a setting (`overview.layout`, `grid` default; `zones` puts the suggestions left and the
  bank right on the golden ratio with the key figures below; `figures_first` puts the figures on top). At phone
  width every layout is one column. Built.

### Card finish

- A card lifts off the page by ONE soft edge, `--t-shadow-card` (`appearance.card_depth`, `soft` default, `flat`).
- A card rounds by `--t-radius-card`, 14px (`appearance.card_radius`, `large` default, `medium` 10px, `small` 6px).
- Fields and buttons keep their smaller radius, so cards and controls stay distinct.
- Built: the tokens in both themes, the root attributes (`app/src/app/finish.tsx`), the shared `.panel`, the Übersicht
  tiles, cards and bank band. Other surfaces pick it up as they adopt `.panel` or the tokens.

### Lists of rows

- **One column template shared by every row**, so dates and amounts line up from row to row.
- **No reserved invisible columns**: an empty box column, a hint column no row uses, or an action column held open
  at zero opacity is room the text needs.
- **Columns are as wide as their longest entry** (D216, one shared grid per list, `lines.columns = content`); the
  free space sits at the end of the row (`lines.spare_space = end`). Nothing is cut while any space is free and no
  text wraps beside free space; only a full row cuts, the account first, then the booking text, the name last.
  Never cut mid-glyph. On a phone a row is two lines, the account (what Buchen books) first on line 2.
- **A hovered row is ONE continuous tint**, inset 8px past its text with a 6px radius (`appearance.row_hover`,
  `inset` default, `full`), never a tint per cell.
- **Row actions in their own column**, dimmed at rest, full ink on hover or focus (`attention.row_actions`, `column`
  default; `over_date`, `column_hover`).
- Built: the Übersicht's Vorschläge card, as scoped overrides in `SuggestionsCard.css`. Follows: Pendenzen and every
  other list, through D212's shared row (the overrides then go).

### Figures and their dates

- **A date under a figure always carries its word**: "Stand 20.11." for today, "Stichtag 30.11." for a cut-off,
  "Periode bis 31.12." for a VAT period (`overview.tile_date`, `shown` default; `hover` puts the long words in the
  tooltip, `hidden`). Built: the Übersicht key figures.
- **A figure with no source is hidden until it has one; a real zero stays** (`overview.unset_tiles`, `hide`
  default; `setup` shows it with one link to where its source is set up). It stays choosable in the card sheet.
  Built: the Übersicht.
- One word per place: the bank inbox is "Bankzeilen" on every page. Built: the Übersicht and the menu; follows:
  Pendenzen ("Im Bankeingang öffnen").

### The menu

- **The menu starts collapsed on every visit**: a group the person opens stays open while they work, only the
  current page's group opens by itself, and nothing is remembered into the next visit (`nav.group_remember`,
  `session` default; `stored` keeps D211's saved groups). Built.
- **The collapsed menu opens in place**: the same icons in the same order and the same rows; only the labels slide
  in. Built.
- **One footer for both menu states, light and dark included** (`nav.theme_toggle`, `footer` default;
  `status_menu`). D216: the icons on one row, the company name in full on its own line at the very bottom
  (`nav.footer_layout = stacked`).

### Settings

- A page link is the word itself, never a word plus an arrow button.
- Setting pages use the full width, in two columns from 1200px with the name and its control close together, one
  column below (D216, `settings.layout`, `two_columns` default).
- A choice whose meaning one icon carries unambiguously is an icon segment with its word on hover (Farbschema,
  Dichte); the rest keep their words (Bewegung, Datumsformat, Vorzeichen) (`settings.choice_style`, `icons` default;
  `words`).
- A choice with a visible effect applies at once, on the page the person is looking at.
- The reset and history glyphs sit beside the control, never over the label.
- Follows: all of it, after D212 phase A (the Einstellungen areas and their search).

### Fields and open rows

- **Fields read as fields everywhere, Bank included**: an editable control has the `.field` ground (`--t-bg-elev`,
  `--t-border-strong`), a fact has none.
- **An open row never takes the brass tint**; it takes `--t-bg-soft`.
- Follows: Bank, inside D212 phase B (`LineExpansion`). Pendenzen already follows it (D207).

### Lists of to-dos

- **The row opens; only a money act keeps a worded button** ("Mahnlauf ausstellen"), every other act is the row
  click or a glyph on hover (`attention.todo_actions`, `row` default; `text`). Follows: Pendenzen, after D212.


## The Buchungszeile (D215, 20.11.2026)

One transaction line, the same on Bank, Pendenzen, the Übersicht's Vorschläge and every other place a booking shows;
only the frame around it differs. The design pass behind it: `docs/planning/ux-transaction-line-2026-11-20.md`. Each
rule names its setting and default (D172).

### The line

- **Closed:** date, counterparty, booking text in full ink, what it books (the rule's name or the agent's account,
  one source glyph: a filled star for a rule, the agent mark for the agent), the signed amount, the actions column.
  No MWST column: the code lives with its leg. The closed row already shows what Buchen will do.
- **Open (`lines.layout`, `ledger` default; `fields`, `sheet`):** on the same row line the booking text becomes its
  field and "what it books" becomes the rule dropdown. Under it the legs: Soll, Haben, MWST, Betrag, Soll and Haben in
  their own columns with the account number and name. The legs a person can change are fields; the bank side and the
  derived VAT legs stay plain. A plus in a ring adds a leg; that is Aufteilen. The facts (Valuta, the bank's text when
  it differs, the original currency and rate, the reference as a quiet copy button, the Beleg) sit on the left.
- **Every control sits on a row line**, never between two rows.
- **Say each fact once.** An account appears once on the open line, the rule is named once, no "seit", no restated
  route, no sentence that repeats what the legs show.

### The rule

- **The rule is a dropdown on every open line**: the applied rule checked, the other rules of this counterparty with
  what they match as their second line ("Hausbank, Geld raus"), Keine Regel, Neue Regel aus dieser Zeile. Changing it
  re-books the line by that rule. Nothing changes a rule silently.
- **A rule's name says what it books**, generated from its legs: "Auf 6940 Bankspesen", "Aufgeteilt auf 5 Konten",
  "Nicht buchen" (`bank.rule_name`, `effect` default; `label`, the person's own label).
- **"Als Regel speichern" lives in the rule dropdown only** (`lines.rule_save`, `dropdown` default; `star`, D207's
  one-click star beside the check).

### Actions

- **Every action of a bank line on every surface**: Buchen or Freigeben, Ablehnen, the rule, Konto, MWST, Aufteilen,
  Abgleichen, offene Rechnung, Beleg, Ignorieren, Agent fragen. A surface never routes to another page for one.
- **The commit and the menu at the row's end; the rare actions as icons in the same actions column**, under the
  row's three buttons on the open line, their words on hover and focus (D216, `lines.rare_place`, `actions_column`
  default; `menu`, `bottom_left`). On a phone the actions sit on line 2 under the amount (`lines.phone_actions`).
- **A commit that cannot act stays in place, disabled, its reason on hover.** A booking leaves with Rückgängig in the
  toast.

### One ground, one ink, one type scale

- Page `--t-bg`, the open line `--t-bg-soft`, fields and lists `--t-bg-elev`. Nothing else fills.
- Text `--t-text`, support `--t-text-dim`; the booking text is in the ink of all other text. Colour only on the money
  sign (`--t-danger` minus, `--t-success` plus), a warning, and brass on the money commit and focus.
- Three sizes: 14, 13 and 12 px. No underlined text links: a glyph, or the value itself as a quiet button.
- No text cut where there is room; a narrow row goes to two lines, never mid-word.

### Sorting and filtering a list (D262, the standard for every list)

Every list of the Studio sorts and filters through its column heads, with the shared head
(`app/src/components/HeaderFilter`) and the shared signs (`app/src/lib/headerQuery.ts`). No list builds its own.

- **A click on a column's name sorts**: first click, second click the other way, third click back to the list's own
  order (`tables.sort_cycle`, `asc_desc_off` default; `desc_asc_off`). The arrow beside the name is the only mark;
  where the list's own order is one column's (Bank: the date, newest first) that column shows it as a quiet arrow.
  Blanks sort last both ways; ties keep the list's own order.
- **The funnel beside the name opens a menu BELOW the name** (inside the window, measured): Auf, Ab, Standard; one field for the signs; the column's
  values with their counts under the other filters, where a click cycles only this, without this, all again. An
  amount column shows the quick list instead (Eingang, Ausgang, unter 100, 100 bis 1'000, über 1'000, Fremdwährung).
  Enter, Escape or a press outside closes it.
- **An active filter stands in the head row**, beside the funnel, with its cross; the funnel turns from faint to text
  ink. No accent anywhere in the head (D137). Nothing else marks it.
- **The head is ONE row, no taller than a head without filters** (the owner, 04.12.2026: no dead space). Its controls
  keep their 32px target by overhanging the line; nothing is reserved below the names.
- **Nothing moves a column**: the arrow keeps its room while unsorted; the filter takes only the room its cell has and
  shortens with an ellipsis (with no room left, the filled funnel alone marks it, its value on hover); while a filter
  is set the columns keep the widths they had without it (a resize lets them follow the window). A column is never
  narrower than its head, and the head takes as little width as it can (its targets overhang sideways too). Every
  head has its funnel right of its name, the date's too. On a phone the account yields so the booking text stays in
  view (`lines.phone_meta`).
- **Columns are sized by their content** (D262 round 3): a name or text column is as wide as its longest entry, and
  the account column takes what is left (at least 8rem). When the row is full, the account gives way first
  (`lines.cut_first`, `account` default; `text`). No text is cut while the row has room.
- **Nothing reserves room it does not use** (`lines.account_room`, `spare` default; `kept`): the actions column is as
  wide as the most buttons a line shows or the heads' tools need (never only the filtered ones; the clear-all keeps
  its place), the date's head ends with its dates over the
  empty mark column, and a one-account rule shows its account under «Buchen auf» (the head says «auf»).
- **One filter system**: while the heads filter, a list has no other filter control in its toolbar. The filters no
  head covers sit behind one «Weitere Filter» icon beside the heads' reset and `?` (on a phone: in the columns sheet).
  A filter a head covers is never offered there. A set one stands as a chip with its cross. The title counts «n von N» while the heads hide rows.
- **Amounts sort by their sign** (`tables.amount_sort`, `signed` default: money out first; `size`).
- **A head describes its rows**: where a list mixes kinds (Pendenzen: bank lines and to-dos), the heads are the
  bank lines' heads, sort and filter that section only, and show only while it has lines. A head over a list that
  had none before takes no new height (it sits in the band above the list).
- **Beside the heads**: a term not understood, named and ignored (the other terms still apply); clear-all, then its
  undo for a few seconds; the sign list behind the info icon; "n ausgewählt, ausgeblendet" when the filters hide
  ticked rows. A batch acts on the shown ticks only.
- **On a phone** the heads cost no line at rest: a sort icon beside the page's search opens a sheet from the bottom
  with every column (its name sorts, its funnel opens the same menu, "n Zeilen zeigen"). While a filter is set, one
  strip of the filtered columns stands over the list, their chips and the tools at its end.
- **Filters and sort are remembered per list** (`tables.filter_memory`, `remember` default; `session`). The head can
  be switched off (`tables.header_filter`, `menu` default; `off`: names only).
- **A list that pages** hands the head's state to its list verb (`mode: 'server'`); a list whose action acts on the
  whole set sorts only (`sortOnly`); a column that cannot sort or filter (a running balance, an input cell) says so
  per column. Grouped rows and several tables share one head through `view.apply`.

**The signs** (one parser, the same in every list):

| Sign | Means |
|---|---|
| `x` | contains x (any of several values for a name and its message) |
| `!x` | without x |
| `a, b` | any of them; `"Kunz, Partner"` keeps its comma |
| `*`, `?` | any characters, one character (anchored: `Holz*` starts with Holz) |
| `=x`, `=`, `!=` | exactly x, blank, not blank |
| `>`, `<`, `>=`, `<=` | compare (amounts by size unless a sign is typed: `tables.amount_sign`, `size` default; `signed`) |
| `a..b`, `a-b` | from to, either order |
| `+`, `-` | money in, money out |
| `USD`, `!CHF` | the currency, a foreign currency |
| `1'234.50` | an amount in Swiss format (a comma separates values) |
| `31.12.2026`, `31.12.`, `12.2026`, `2026` | a day, a day this year, a month, a year |

### Lists and pages

- **The Bank list scrolls with the page; its header stays** (`bank.list_scroll`, `page` default; `box`).
- **A Pendenzen line opens to the full Buchungszeile** (`attention.open_line`, `full` default; `compact`).
- **Date fields show TT.MM.JJJJ and stand exactly as tall as the filters beside them** (32px, 13px type).

### The Übersicht, round 3

- **Tiles on one line are equally tall, the space filled with content** (`overview.item_height`, `row_filled`
  default; `content`, `row`). A card never stretches empty.
- **A card's action sits beside its figure when there is room** ("13 offen" and the Bankzeilen button on one line),
  below it only when there is not.
- **The key figures fold away by one icon** (`overview.figures_toggle`, `icon` default; `heading`, `segments`); the
  folded state is remembered per person.
- **Loading is a skeleton in exactly the shape of what loads** (`overview.loading`, `skeleton` default; `keep_dim`,
  `instant`). Nothing opens, collapses or jumps when the period changes.

### The menu, hover-open

- The hover-open menu shows the same two-row footer as the pinned menu: the icon row, the company name below it.
- A favourite never repeats a row the menu already shows; a group opens in place, never as a flyout.


### Round 4 (D216, 20.11.2026)

The visual spec is the owner-confirmed preview `docs/planning/artifacts/ux-round4-preview.html`. Beyond the amended
rules above:
- **Every control in a header row is exactly as tall as the period segment** (32px at Komfortabel); measured on the
  real build, never asserted.
- **The open line's legs share one grid**: every Soll field as wide as the widest (at least 16rem), a slot for the
  plus on every leg, one edge for Haben. Each fact once: with no rule the rule field reads "Keine Regel" and the
  account lives only in its leg.
- **The currency code sits on every amount at a fixed place** (`money.currency_code = every_row`).
- **"Regel geändert" is one glyph before the date**, its words on hover; never a second line.
- **One bold figure per card; dark cards keep their edge; text contrast at least 4.5:1** in both themes.
- **The UI before the owner:** every rendered unit is judged by a non-author against the preview before he sees it.

## The leading object (D271, D272, 12.12.2026)

Four rounds on the MWST-Abrechnung and two on the Bank list ended in these rules. They bind every screen; the
approved references are `docs/planning/artifacts/mwst-abrechnung-options.html` (round 4) and
`docs/planning/artifacts/bank-list-status-options.html` (Zwei Stapel).

### The main object leads

- **A page shows its main object first, right under the head** (MWST: the form; Bank: the lines). Nothing that
  only describes the object (check tables, reconciliations, lists of dates) sits between the head and it.
- **The main object is the way in.** Every figure on it that has detail is a row that opens, and the detail opens
  below the row. A page never shows the same detail a second time in another shape.
- **One component, one look.** A form, a table or a line is drawn once and looks the same wherever a page shows
  it, at every width. A second, tighter copy beside the first is a defect.

### Problems end where they are fixed

- **A problem is a chip in the head, and only while it exists**: one warn glyph, its count and two words
  ("6 ohne Beleg"), the full sentence on hover. A check that is fine shows nothing, so a clean page has no chip
  line. A glyph with a bare number was not read as a problem.
- **A chip never opens a list to read. It opens the place where the problem is resolved**, with everything needed
  to resolve it: the booking's facts beside the upload for a missing receipt, the open bank lines of the period on
  the Bank page, the bookings behind a difference. Stepping to the next problem of the same kind is one click.
- **No dead ends.** A click on a problem never lands on a view that cannot fix it. Where the fix lives on another
  page, the page opens filtered to exactly these items and carries a back chevron naming where it came from.
- **A count that marks a row is the same mark as the chip** (the warn clip with its number on a Ziffer), so the
  eye follows one sign from the head to the row to the booking.

### Rows, panels and menus

- **Whatever opens is clickable across its whole width**: one hover tint, a focus ring, Enter and Space, a chevron
  at the end. An icon at the end of a row is never the only target.
- **A docked panel never hides what it belongs to.** With the panel open the overview stays on screen at 1440,
  1512 and 1920; the head shrinks to one line that never wraps (marks fall back to glyph and count, the state
  word yields first). On the phone the panel is a full sheet.
- **Columns are as wide as their content, the label takes the room, values sit at the edge.** A box floating in
  the middle of a row with empty space to its right is a defect; so is a label cut beside free space (let it use
  the empty cells of its own row first, wrap it on the phone).
- **A menu is as wide as its content**: label and control sit together on one row, no empty track to the right.
- **One mark, one meaning.** The same glyph with and without a number must not mean two things; a mark that needs
  explaining gets a clearer shape and its words on hover, never a legend (Bank: the receipt mark).

### Dates and deadlines

- **A date a person may change is changed at the date**: an icon beside it, a popover below with one field, saved
  on change with an undo toast. No dialog, no Speichern, no reason (see "Nobody types a reason").
- **A deadline is computed where it is read, from one function.** No screen, checklist or list keeps its own copy
  of a due date; two copies drifted twice in one day. A rule that changes the date is a workspace setting
  (`vat.due_rule`), and the date beside it says which date is the statutory one.

### Everywhere, checked by test

- **Buttons in one row share one height** (`app/src/button-row-height-convention.test.ts`).
- **A popup is always fully on screen**: it opens below its trigger and is moved back inside the pane when it
  would be cut (`app/src/lib/useKeepInView.ts`, `app/src/popup-in-view-convention.test.ts`).
- **Stacked blocks share one gap.** Two blocks never touch and text never sits on a box edge; the gap belongs to
  the stack, not to each block.

### How a design reaches the owner

- **Read this file before every mockup round, not only the first.** Round 2 of the MWST page shipped a mandatory
  reason field against "Nobody types a reason".
- **The coordinator looks at every state in a browser before the owner does**, at his window (1512) first, then
  1440, 1920, phone and dark, and fixes what the eye finds. A script that reports no errors says nothing about a
  box floating mid-row.
- **A mockup shows only what the product can do, or the build says where it differs before he sees it.** A button
  in a mockup is a promise: an accept button that would not post was removed from the Übersicht row.

## Motion

Motion is a courtesy, not a personality (D118 D3):

- **CSS transitions and the native View Transitions API only. No motion library.** Framer
  Motion/Motion is not taken; a spring physics engine for a chevron is the definition of a
  dependency that costs more than it moves.
- **The budget is 120-200ms.** A reveal, a chevron rotation, a rail width snap all live inside it.
  Anything longer is a wait, not a courtesy.
- **`prefers-reduced-motion` is a kill switch, not a suggestion.** The global rule zeroes
  durations AND delays (an animation behind a 3s delay is still a 3s wait for the end state).
  A pointer-tracking drag is not motion in this sense and is never suppressed: it follows the
  finger.
- **A transition never fights the pointer.** The rail's width transition is suppressed during the
  splitter drag; any animated dimension a pointer drives directly does the same.

### Motion levels (D178, 21.10.2026)

Motion is a per-person setting with four levels, stamped on the root like density, and the OS
"reduce motion" beats every one of them:

| Level | What it adds |
|---|---|
| **Calm** | The vocabulary below and nothing else: 120-200 ms, three moments, the hover beat, the loop. |
| **Standard** | One entrance per surface: chart marks grow in 400 ms with a 30 ms stagger. Figures are final from the first frame. |
| **Lively** (the default, owner pick) | Chart marks grow in 700 ms with a 60 ms stagger, the Übersicht's headline figures count up over 700 ms, interactive tiles lift 2 px on hover. |
| **Off** | No motion at all, the same as the OS setting. |

Lively keeps two limits that no level lifts: a count-up runs only on the Übersicht's headline figures,
never in a table, an input, a bank amount or anything you act on, and the layout holds still while
anything moves (the space is reserved, only a fill, a mark or a figure changes). The budget sentence
below governs Calm and every moment the levels do not name.

The levels are tokens like the vocabulary: `--t-motion-grow` (700 ms, Lively's marks and count-up),
`--t-motion-grow-standard` (400 ms), `--t-motion-grow-stagger` (60 ms, Lively's per-mark step;
Standard uses `--t-motion-stagger`) and `--t-lift` (2 px). The person's level is the preference
`appearance.motion`, stamped as `data-motion` on the root by `app/src/lib/motion.ts`;
`app/src/styles/motion.css` maps it to what a chart and a tile read, and `off` repeats the kill
switch. The chart palette is two tokens, `--t-chart-in` and `--t-chart-out`, one per theme.

### The vocabulary: three moments, one ease pair (D122 D-I, 05.09.2026)

Motion is spent on exactly four moments (Arrive and leave joined in D204), plus one hover beat (K-41) and one loading loop (D155), and
each one is a set of tokens in `tokens.css`, never a number typed into a surface. A surface says `var(--t-motion-reveal)`; it never says `200ms`. The
`test/style/motion-tokens.test.mjs` guard holds the set, the values and the kill switch, and
ratchets the raw duration literals left in the Studio down to zero.

| Moment | What moves | Tokens |
|---|---|---|
| **Navigate** (a change of surface) | The new surface enters in 200 ms from 8 px on the travel side (`--t-ease-out`): a fade over the whole 200 ms, the travel settling in the first 80 ms (`--t-motion-nav-out`, the beat the old surface's exit would have taken). The rail pill changes in 120 ms regardless. Same-surface moves (a list to its detail, a route closing a drawer) do not navigate. **The old surface does not leave**: D-I asked for an 80 ms exit, it was built on the View Transitions API and measured (05.09.2026), and a raw click 150 ms after landing was lost four of four while the transition ran, with `pointer-events: none` on `::view-transition` as documented; the act after a navigation cost 325 ms against 172 with the transition nulled. That is the pointer being fought, so the exit was withdrawn. | `--t-motion-nav-out` 80 ms, `--t-motion-nav-in` 200 ms, `--t-motion-pill` 120 ms, `--t-travel` 8 px |
| **Commit** (post, pay, issue, lock, apply) | The pressed control scales to 0.98 in 80 ms. The new or updated row lands in 180 ms from 8 px above, a check draws in 180 ms beside the words, and an `--t-accent-soft` tint on the row decays over 720 ms. Never a toast that says "Success", never colour alone: the `ActionFeedback` primitive carries the words. | `--t-motion-press` 80 ms, `--t-press-scale` 0.98, `--t-motion-commit` 180 ms, `--t-motion-tint` 720 ms |
| **Reveal** (a dock, a drawer, a disclosure) | The panel slides from the edge it lives on in 200 ms; its items follow with a 30 ms per-item stagger over at most three items. A disclosure's body fades under its chevron in 200 ms. | `--t-motion-reveal` 200 ms, `--t-motion-stagger` 30 ms |
| **Arrive and leave** (an item appears or disappears in place: a card shown or hidden, a row approved away, a group opening; D204, 15.11.2026) | The item fades in and scales from 0.98 in 200 ms (`--t-ease-out`) and leaves in 120 ms (`--t-ease-in`). Its neighbours glide into the new space in 200 ms: the layout changes at once and each neighbour plays its old-to-new offset on `transform` (FLIP, the Web Animations API), so a click always lands on the final layout and the pointer is never fought. A height opens and closes with `grid-template-rows` 0fr to 1fr, the closed body `inert`. One helper in `motion.ts` (`arriveLeave`) serves every list, grid and sheet. | `--t-motion-arrive` 200 ms, `--t-motion-leave` 120 ms, `--t-motion-shift` 200 ms, `--t-arrive-scale` 0.98 |
| **Hover** (a pointer over a control; UI polish round 2, K-41) | The one beat under the pointer: a shared primitive's background, ink and edge colour ease in 120 ms (`.btn`, `.field`, `.select-trigger`, `.help-trigger`, the rail tree rows, table row hover). Nothing else moves on hover. | `--t-motion-hover` 120 ms |
| **Loop** (a loading or pending state; owner, 09.10.2026, D155) | A skeleton pulses, or a pending indicator breathes, on one 1400 ms cycle. It is the single allowed exception to the 120-200 ms budget, used only for a skeleton or a pending indicator, never for decoration. Reduced motion stops it. | `--t-motion-loop` 1400 ms |

- **The hover beat is colour only.** It animates `background-color`, `color` and `border-color`,
  never `transition: all`; the only properties that move anywhere are `transform`, `opacity` and
  colours. Keyboard repeats (arrows in the tree and the palette, Escape) never animate, which is
  why the rail tree rows transition fill and ink but not the border their focus cue lives on.
  Before it the button glided and the select beside it snapped: two feels on one screen.
- **One ease pair, and everything else inherits.** Entrances ease out (`--t-ease-out`,
  `cubic-bezier(0.2, 0, 0, 1)`); exits ease in (`--t-ease-in`, `cubic-bezier(0.4, 0, 1, 1)`). There
  is no third curve, no spring, and no per-surface easing.
- A stagger of at most 30 ms per item over at most three items is a delay inside the budget, not a
  fourth duration.
- The two exits (80 ms) sit deliberately under the 120 to 200 ms budget: a departure is felt, never
  watched. The 720 ms tint is not a duration anyone waits on: the row is live from its first frame,
  and the decay only tells the eye which row just changed.
- Reduced motion zeroes every one of these, including the stagger delay; `motion.ts` stamps
  nothing under the setting (no direction, no entrance, no tint).
- The primitives live in `app/src/lib/motion.ts` (`navigate`, `commitAck`, `useCommitAck`) and
  `app/src/styles/motion.css` (the `motion-reveal--*` classes, the `[data-just-committed]` hook,
  the `motion-nav-enter` entrance). The Navigate moment is wired once, at the router. The View
  Transitions API stays permitted (D3) and stays unused: on the harness Chromium it holds the
  pointer for its whole life (about 250 ms with a single 80 ms exit declared, because the user
  agent's group animations run regardless) and drops a click issued meanwhile. Re-measure before
  reaching for it again; do not re-add it on the strength of the documentation.

## Website (D181)

tillbooks.ch is the Studio's family, not a second brand (owner, 28.10.2026: visual direction A,
"Brass, refined"). It uses the same Brass tokens, the same one typeface and the same accent budget,
and it adds no colour. What it adds lives in `web/src/styles/site.css` as `--t-site-*` tokens, because
a page read from a couch is not a ledger read at a desk:

- **A bigger scale with a display step.** The home H1 is `--t-site-font-display`: 58px on desktop,
  36px on a phone, weight 700, tracking -0.035em. An inner page's H1 is `--t-site-font-title` (48 to
  32), a band title `--t-site-font-h2` (40 to 26), a lede 20 to 17, body 16 on a 1.6 line. 700 stays
  the ceiling; sentence case everywhere; eyebrows and section labels are dim ink, never brass.
- **One rhythm.** A band is 96px top and bottom on desktop and 64px at mobile width
  (`--t-site-band-y`); two bands on the same ground share one gap instead of stacking two.
- **Soft depth, one shadow.** An elevated panel or a product shot lifts by the background step plus
  `--t-site-shadow-panel`, one soft shadow defined for both themes. This is the website's one
  exception to "no shadow" on panels; it is still never a stack, never a glow, and never a border
  around every card.
- **Pill buttons.** Primary (brass, at most one per band), quiet (neutral with a control edge) and
  link (ink with an arrow). 44px tall, 36px only in the desktop bar.
- **The accent budget is the Studio's**: the single primary action, focus and the selected item.
  "Get TILL" is one primary style on every page; on /start it carries `aria-current` and keeps its
  style. The GitHub control is ink, never brass.
- **Focus is a 2px brass outline** on the website, offset 2px. The Studio's "Sehr subtil" halo is
  tuned for bordered controls in dense tables; on borderless marketing links it would vanish.
- **Motion is transform only** (owner: "subtle movement only"). A Reveal nudges an element that
  starts below the fold by `--t-travel` (8px) and settles it in `--t-motion-reveal`. Content is
  never at `opacity: 0` waiting for an observer, the hero never moves, and reduced motion or a
  missing script leaves the page exactly as authored. `test/web/site-foundation.test.mjs` holds it.
- **The header** is wordmark, Product menu, Compare, Resources menu, GitHub, the language switch and
  Get TILL: seven controls, at the S11 cap. The menus are disclosure buttons that also work on hover
  and degrade without script. Below 900px the nav collapses into a full-sitemap panel over a scrim,
  rows 44px, and the language switch and Get TILL stay in the bar.
- **The footer** is five grouped columns (Product, Compare, Resources, Community, Company) from the
  same map as the mobile menu (`web/src/data/sitemap.mjs`), links at least 32px tall (44px on a
  phone). Community carries GitHub Discussions for questions, an issue for bugs and the mailto as
  an equal path.
- **Shared components** live in `web/src/components/ui/`: Section, PageHero, Button, CtaPair,
  GitHubButton, Badge (icon plus text, never colour alone) and Reveal. A page reaches for them
  rather than restyling a band, a hero or a button of its own.

## Dependencies

The Studio is zero-UI-dependency by default, and every exception is named here (D118 D1/D2). A
dependency is adopted ON ITS TRIGGER, never in advance, and "we might need it" is not a trigger:

| Dependency | Trigger |
|---|---|
| Base UI (per component) | Only when hand-rolling that one primitive would cost 500+ lines (an anchored combobox is the likely first case). Radix, Ark and Headless UI are off the table. |
| dnd-kit | The Favoriten reorder, since D178 the personal menu order, and since D180 the Übersicht's key figures and cards, ALWAYS paired with a non-drag move (WCAG 2.5.7: Alt+Arrow on the focused item and the item's Mehr menu). Drag without that alternative is a defect, not a phase one. One wrapper, `app/src/components/SortableList.tsx`, serves all of them. |
| TanStack Virtual | Only when a list measurably janks (~2'000 rendered rows). Measured, not feared. |
| react-resizable-panels | The first genuine multi-panel surface, if one ever ships. Explicitly NOT the rail splitter, which stays hand-rolled. |
| TanStack Table | Deferred. Revisit only if user-configurable columns/grouping become a product requirement. |

Charts are hand-rolled SVG on one shared primitive (extracted from the creditor-payments liquidity
chart, D178), never a chart library; the /bank detail area's dock drag and divider are hand-rolled
like the rail splitter. The rail splitter stays hand-rolled: it shipped as ~160 lines against the WAI-ARIA window splitter
pattern, which is the proof the zero-dep default holds for interactions of that size. No motion
library (see Motion), no scrollbar library (see Layout), no command-palette library (the cmdk
ranking IDEA is vendored as ~30 lines, the dependency is not).

## The five states

Every surface handles all five, and "we'll add it later" is not one of them:

| State | Rule |
|---|---|
| **loading** | Skeleton matching the real layout. Never a spinner in a panel that knows its shape. Nothing appears before 200ms (a local read usually lands first), and once shown an indicator stays at least 300ms, so it never flickers (K-34, D137). The skeleton has the measure of what it stands for: a table draws its head strip and its rows at the row height they will take, a tile grid draws its tiles, and nothing grows when the data lands. A "wird geladen" sentence is for screen readers only. The rail, tabs, headers, buttons, inputs, menus and dialogs never skeleton. |
| **empty** | Says what this is and invites the first action. Never just "No data". The formula (K-33, D137): the title names what is missing, short, with a full stop ("Noch keine Zahlungen."); one sentence under 14 words says when something will appear; the one action mirrors the title ("Zahlung erfassen", never "Loslegen"), with at most one secondary beside it; the glyph is 32px at most; the block is left-aligned and replaces the table rather than sitting inside it. A FILTERED empty state says what the filter hides and offers "Filter zurücksetzen", never a create. |
| **error** | Says what happened and what to do, and offers a way out (retry, at minimum). Never a stack trace, never "Something went wrong". |
| **success** | The data. No confetti, no toast that says "Success!". Every figure and row offers a next action: open, drill in, act. |
| **permission-denied** | A padlock panel that says the right is missing, not a blank screen and not a lie. The action that would fail is hidden or disabled, never shown and then rejected. |

## Accessibility

**WCAG 2.2 AA is a gate, not an aspiration.**

- Contrast: 4.5:1 for body text, 3:1 for large text and UI boundaries. The Ink text-on-paper pairs
  are chosen to clear this in both themes.
- Colour is never the only carrier of meaning. A red number also has a sign or a glyph; a status
  colour always travels with icon and text.
- **Links.** Standalone (action) links, a lone call to action or a list of destinations, are NOT
  underlined at rest: they are distinguished by their accent colour and their position, and the
  underline appears on hover as the affordance cue (the owner's "Ohne Unterstrich, Hover-Cue"
  pick). WCAG 1.4.1 (use of colour) governs a link sitting INSIDE a block of running text, where
  colour alone cannot mark it apart from the surrounding prose; such an inline-prose link keeps an
  at-rest underline, scoped to a real prose container (there is none in the Studio today).
  - **The global anchor rules are zero-specificity and colour only** (UI polish round 2, A1/A2,
    23.09.2026). `:where(a)` and `:where(a:hover)` set the accent and its hover step and nothing
    else, so every component class on an `<a>` wins by construction. They used to be a bare `a` and
    `a:hover` with an underline, and the `a:hover` at (0,1,1) outranked `.btn--primary { color }` on
    every router `<Link>` styled as a button: the primary door read brass on brass, measured 1.00:1
    in both themes.
  - **Underline on hover is an explicit opt-in for text links, never something an element
    inherits.** A text link (a sentence link, a link inside running text, a document number in a
    table cell, a list of destinations) carries `link-inline`, or sits in one of the four prose
    scopes (`.help-body`, `.state-body`, `.consequence-line-text`, `.diag-prose`), written entirely
    inside `:where()`. A surface link class may spell the same opt-in locally (`.help-link`,
    `.pay-link`, `.documents-back`).
  - **Chrome never underlines, in any state.** Nav rows, buttons, tabs, list and card rows, chips,
    tiles, palette items and tree toggles: their hover affordance is the soft `--t-bg-soft` fill (the
    macOS sidebar), and every `.btn` variant states its own colour and `text-decoration: none` at
    rest, on hover, active and focus-visible. `test/style/anchor-state-specificity.test.mjs` holds
    all three facts.
- Every interactive element is keyboard-reachable with a **visible, never-removed focus indicator**:
  the owner's "Sehr subtil" treatment, where the control's border shifts to the accent
  (`--t-focus-border`) and a faint 2px accent-soft halo sits just outside it (`--t-focus-ring`), per
  `tokens.css`. No detached outline. The border going from grey to brass is the primary cue, so the
  indicator stays clearly visible in both themes (WCAG 2.4.7). A control that carries its own resting
  shadow (a raised button, an interactive tile) layers the halo outside that shadow rather than
  replacing it.
  - **Every focusable control has a border, transparent where it shows none, so the border cue
    exists** (UI polish round 2, K-10, D137). The token focus selector is
    `:is(a, button, input, select, textarea, [tabindex]):focus-visible`, specificity (0,2,0), so a
    control's resting single-class border never outranks it. (Its `:where()` predecessor was (0,1,0),
    not 0: the grey border of every select, search field and tab stayed put under focus, and on the
    22 borderless controls, the rail rows among them, only the halo arrived at 1.15:1.) The 1px comes
    out of the padding, so no box moves; a tile that drops its hairline sets `border-color:
    transparent`, never `border: none`.
  - **The measured cue, and what it does and does not claim.** On a bordered control the swap from
    the grey boundary to brass measures 1.74:1 in light and 2.51:1 in dark; on a borderless one the
    brass edge measures 5.79:1 against the page in light and 8.50:1 in dark. That meets AA through
    1.4.11; it does not meet AAA 2.4.13 (3:1 between the focused and unfocused states), and AAA is not
    claimed. This is the accepted pick: a solid 2px ring would reverse "Sehr subtil".
    `test/style/focus-border-cue.test.mjs` holds the selector and the borders.
- `prefers-reduced-motion` is honoured everywhere. Motion is a courtesy, not a personality.
- **Every drag has a single-pointer, non-dragging alternative** (WCAG 2.5.7): visible buttons, not
  a second keyboard grabber. The drag handle itself stays pointer-only and hidden from assistive
  tech, so there is exactly one keyboard path and it is the buttons.
- Light/dark parity is part of this gate: an element unreadable in one theme fails.
- **Tap targets follow the two-tier rule** (D116, 2026-08-21; supersedes the earlier flat 44px). The
  WCAG 2.2 AA floor (2.5.8 Target Size Minimum) is 24px and is never crossed. Above it:
  - **Standalone and primary controls, and every control on a mobile-width layout, are at least
    44px** (WCAG 2.5.5). This was being missed by default: a bare `<input type="checkbox">` measures
    16px and a radio 13px, so **every native checkbox and radio in the Studio failed it** until the
    G08 gate measured them (2026-07-25, D46). Style the control or wrap it; do not replace it with a
    div, because the real control is what carries the label, the focus ring and the keyboard
    behaviour.
  - **Controls embedded in a dense data row or a toolbar may sit in a denser band, minimum ~32px**,
    comfortably above the 24px AA floor. A desktop-first ledger packs many rows; forcing 44px into a
    dense table costs real density for no compliance gain. The `/ux-architect` gate judges a control
    against its tier (a layout-context call a CSS lint cannot make reliably); it is not a piecemeal
    per-surface exception.
  - **The shared small controls sit on the floor, never under it** (K-14, D137). A small button
    (`.btn--sm`) is 32px in BOTH densities; Kompakt does not shrink it, because Kompakt's control
    height already is the floor. A table checkbox sits in a 32x32 `.check-cell` label with the
    native 16px box centred (the control itself stays native). The help trigger is a 32px circle
    with its 16px glyph, and in the surface header an invisible 44px hit area around it.
  - **The rail is the one stated exception to the dense band** (D138, 24.09.2026). Its rows sit on a
    28px band with a 2px gap (a 30px pitch), under the ~32px dense band and still above the 24px AA
    floor; a control inside a rail row (the pin star, a Favoriten row control) keeps a 24px hit
    target. The exception is the rail's alone: it is a column of navigation rows read at a glance,
    and at 32px the tree with one group open scrolled at 1280x800. It is not a precedent for a table
    row, a toolbar or any other control.
  - **The rail's 28px band never reaches a touch layout.** Below 767px the rail is the overlay
    drawer and every row in it (leaves, group and parent rows, the Favoriten header and rows) grows to
    44px; the 2px gap and the type are unchanged, so the drawer is the same column at a touch pitch.
- **An error a person can see must be one they can report.** `ErrorBanner` carries the "Report this
  error" affordance (G08); a second error component that renders a failure without it is a dead end
  by construction. Either it offers the affordance or it gives way to `ErrorBanner`. Found the same
  way: `SaveStatus` on the Setup surface renders the most-used write's failures and offered nothing.
- `jest-axe` runs on changed components. A violation fails the build.

## i18n

de-CH and en are both first-class from day one. fr-CH and it-CH follow.

- **No hardcoded strings.** A tripwire test fails the build on any literal in a component.
- **Locale completeness** is a test: a key present in one locale and missing in another fails.
- de-CH uses **real umlauts** (ä, ö, ü) and **never `ß`**. Swiss German does not have the
  character at all. It is always `ss`.
- German runs ~30% longer than English. Design the layout for German and English will fit. The
  other way round produces a broken German UI, every time.
- **One address register across the whole product, and it is `du`** (D54, 29.07.2026, reversing
  D49 the same day). Two registers on one screen reads as two products, and it happened: the G08
  strings arrived in `Sie` while the shell said `du`, inches apart (D46). The argument for `du` is
  what TILL is rather than who reads it: an **open-source ERP** wants the same register it would use
  in an issue thread or a release note, and `Sie` buys formality at the price of distance.
- **`Sie` as the polite address never appears in de-CH. `sie` as the third-person pronoun is
  untouched.** German capitalises the pronoun at the start of a sentence, so `Das ist eine QR-IBAN.
  Sie kann nur Zahlungen empfangen.` is correct and must survive. A find-and-replace on the word
  `Sie` corrupts it. Only address constructions convert.
- **A locale test pins the register**, banning the unambiguous address forms (`Bitte ... Sie`,
  `haben/können/sind Sie`, the polite possessive `Ihr`) rather than the bare word. D48 and D49 both
  asked for this test and neither shipped it, which is exactly why the register could flip twice
  with nothing going red. It lives at `test/style/address-register.test.mjs`.
- **The domain is German, the technology is English** (D56). Established IT terms stay in English
  because translating a term of art makes it read as a translation: `local first`, not
  `lokal zuerst`; `open source`, `MCP-Server`, `Repository`, `Commit`. This does **not** license
  anglicising the accounting vocabulary, which is the opposite case. A Treuhänder judges you on
  `Rechnung`, `MWST`, `Beleg`, `Buchung` and `Kontenrahmen KMU`, and an English word in that slot
  reads as someone who has not done Swiss books.
- Money is formatted `CHF 1'234.55`. The Swiss thousands separator is an apostrophe.
- Dates are `TT.MM.JJJJ` in de-CH.

## Copy voice

- **Sentence case.** Never Title Case, never ALL-CAPS.
- Plain, humanized, active voice. The software is calm and does not perform enthusiasm.
- Errors say what happened and what to do. Empty states invite a first action.
- No coined jargon: the words on screen are the words a Treuhänder or a shop owner already uses.
- All outward and in-app copy runs through the humanizer for its language (`/humanizer-en`,
  `/humanizer-de`), and de-CH copy keeps its real umlauts.
- **Consequence sentences (D156).** At most two sentences: what happens, in the words an owner uses
  ("books", "issues", "sends"), then what you can still do afterwards, naming the correction or
  saying plainly there is no way back. Never "irreversible" or "immutable" where a governed way back
  exists, never a way back that does not exist. A correction is a new entry and both stay traceable
  (de-CH: "Korrekturbuchung", the original stays visible); never "the law forbids".
