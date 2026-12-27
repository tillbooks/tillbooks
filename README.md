# TILL

[![npm (beta)](https://img.shields.io/npm/v/tillbooks/beta?label=npm%20beta&color=555)](https://www.npmjs.com/package/tillbooks)
[![MCP Registry](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fregistry.modelcontextprotocol.io%2Fv0%2Fservers%2Fio.github.tillbooks%252Ftillbooks%2Fversions%2Flatest&query=%24.server.version&label=MCP%20Registry&color=555)](https://registry.modelcontextprotocol.io/v0/servers?search=tillbooks)
[![Glama score](https://glama.ai/mcp/servers/tillbooks/tillbooks/badges/score.svg)](https://glama.ai/mcp/servers/tillbooks/tillbooks)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/tillbooks/tillbooks)
[![License: MIT](https://img.shields.io/badge/license-MIT-555)](LICENSE)

**Trusted Independent Ledger Library.** An agent-first ERP for Swiss SMEs.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://tillbooks.ch/product/crops/hero-d-en-dark-1120.webp">
  <img alt="The TILL Studio showing an invoice with its VAT summary and the Swiss QR payment part" src="https://tillbooks.ch/product/crops/hero-d-en-light-1120.webp" width="840">
</picture>

TILL is a free, open-source (MIT) ERP for Swiss small businesses: sales, purchasing, payments, stock,
projects, books and MWST, QR-bills included. Your AI agent runs it over MCP, and the Studio (the app
you work in) shows you what it did. `till mcp` lists 51 MCP tools by default, the ones a month of
bookkeeping needs, and `call_tool` reaches almost all of the 1486 verbs. It works with Claude Desktop, Cursor and
other MCP clients that can start a local stdio server. TILL runs on your own computer, or on a
server you host yourself. Your books are a single SQLite file on that machine, and no server of ours
holds a copy.

By default, the agent waits for your OK before it books anything, moves your money or grants access: it drafts, and you approve. For each of
those areas you decide whether it may act on its own. Much of what you can change back, such
as drafts and contact details, runs without asking, and every call the agent makes is recorded.
The dial covers agents that connect to TILL. An agent that can drive your browser or run commands on
your computer can act as you: give your agent TILL, not your browser or your shell.

> **Public beta, version 1.0.0-beta.12.** Nomadik GmbH, the company behind TILL, keeps its own books
> in it. If you move your books to TILL, keep your old system running until the figures match, and
> read [what the beta does not do yet](#what-the-beta-does-not-do-yet) first.

Try it in one line (Node.js 22+, macOS or Linux), then open the demo company:

```bash
npm install -g tillbooks@beta && till up
```

On a Mac with Apple silicon and no terminal at hand: download the signed Mac app (`TILL-macos.dmg`)
from [tillbooks.ch/en/start](https://tillbooks.ch/en/start/) or from the newest
[release](https://github.com/tillbooks/tillbooks/releases). It brings its own runtime, so you need no Node.js.

If TILL could be useful to you, a star on GitHub helps other Swiss businesses find it.

## Why

TILL is MIT licensed and costs nothing. You can run it, change it and keep it, with no limit on
users, companies or bookings, and your books stay on a computer you control. It is built for what
makes Swiss books Swiss:

- **QR-bill** (Swiss QR-Rechnung) with the structured-address standard
- **MWST** at 8.1%, 3.8% and 2.6%, with the effective and the Saldosteuersatz method, and the
  MWST-Abrechnung drawn straight from the ledger
- **Kontenrahmen KMU** seeded out of the box
- **ISO 20022** banking: camt.053 statements in, pain.001 payment files out
- de-CH and en

## What TILL covers

- Accounting: double-entry ledger, period locks and year close, foreign currencies and revaluation,
  accruals, fixed assets, and several companies in one install.
- MWST: the MWST-Abrechnung per period, reconciled to the ledger, and the eCH-0217 file you upload
  to the ESTV ePortal.
- Sales: quotes, orders, delivery notes, invoices with the QR-bill, credit notes, recurring invoices,
  reminder letters and the open-items list.
- Purchasing: supplier bills with input VAT, purchase orders, goods receipt, expense claims, and
  pain.001 payment files that you release in your eBanking. TILL never sends a payment.
- Bank: import the camt.053 statements from your eBanking. The bank inbox proposes a booking for
  each line it can place, and you confirm it. When a EUR account settles a EUR invoice or supplier bill
  in a CHF book, the bank balance tracks the EUR payment and the journal records its CHF value.
- Contacts and CRM, products and stock (warehouses, lots and serial numbers, stock valuation),
  projects and time tracking, documents, reports.
- Moving in: import from bexio's CSV and Excel exports (there is no bexio API connection), a trial
  company to try the import on, and a parallel run that checks TILL's figures against your old
  system. Your invoice numbers carry on, the opening balance is one step, and stock, the asset
  register and your employees come over. The wage history and lot or serial tracked stock do not,
  and last year's journal lands in a read-only archive beside the live books.

## The ledger is not negotiable

Posted entries are append-only and immutable. A correction is a **reversing entry**, never a
destructive edit, exactly as real accounting works. Posting is idempotent: a double-post does not
double-count. These are asserted in the test suite, not merely promised in a README.

## Install and run

You need Node.js 22 or newer on macOS or Linux. The quickest way in is to let your agent do it:
[tillbooks.ch/en/start](https://tillbooks.ch/en/start/) has a setup prompt for Claude Code (terminal or
desktop app), Cursor or Windsurf: it installs TILL, starts the Studio, asks you to open the demo
company and connects itself. By hand, it is two commands:

```bash
npm install -g tillbooks@beta
till up
```

Keep the `@beta` tag: it always points at the newest beta.

`till up` starts the Studio at `http://127.0.0.1:8788` and opens it in your browser. It listens on
your own machine only. The first screen offers three ways in: create a new ledger, restore a backup,
or restart TILL on an existing database file. Beneath them, **Try the demo** sets up a demo workspace
with sample postings. Your books go to `~/.till/till.db`; set `TILL_DB_PATH` to put them somewhere
else.

To connect an MCP client such as Claude Desktop or Cursor, point it at the stdio server. No account
and no API key are needed:

```json
{
  "mcpServers": {
    "tillbooks": {
      "command": "npx",
      "args": ["-y", "tillbooks@beta", "mcp"]
    }
  }
}
```

In Claude Code, the same server is one line:

```bash
claude mcp add tillbooks -- npx -y tillbooks@beta mcp
```

Or install it as a plugin, which pins the server to the current beta. In Claude Code, add this
repository as a marketplace once, then install the plugin from it:

```text
/plugin marketplace add tillbooks/tillbooks
/plugin install tillbooks@tillbooks
```

The same [plugin folder](plugins/tillbooks) works in Cursor.

The agent and the Studio work on the same file, so what the agent does shows up in the Studio.

To work on TILL itself, build it from a checkout:

```bash
npm run setup            # installs the core and the Studio dependencies
npm run build:all        # builds the core into dist/ and the Studio into app/dist/
node bin/till.mjs up
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the full dev setup, and
[the quickstart](site-docs/quickstart.mdx) walks through the first run.

## Start 2027 in TILL

Many companies change their books at the turn of the year, and for good reason: 1 January is the
cleanest day to start with real figures. Open a new book, set the opening balance from your old
system's closing figures, let your invoice numbers carry on, and keep the old system running for the
first quarter. The parallel run compares the trial balance, the MWST figures and the open items to
the Rappen. Switch off the old system only when they match.

## Your data

- Your books are one SQLite file. You can copy it, back it up and open it with standard tools.
- No account, no sign-up, no telemetry. TILL does not report on you or on how you use it. Error
  details are recorded only if you switch that on, they stay on your machine, and they leave it only
  in a feedback mail you send yourself.
- You can export a whole company at any time in an open, documented format, and a backup restores
  into a fresh workspace without touching the ones you have.

## Privacy Policy

TILL is software you run yourself. Nomadik GmbH, which publishes it, does not run a server for it and
receives nothing from it. This covers the `tillbooks` package, its MCP server, the Studio and the
plugin in [plugins/tillbooks](plugins/tillbooks).

- **Data collection.** TILL collects no data about you or how you use it: no account, no sign-up, no
  telemetry, no analytics. Error details are recorded only if you switch that on.
- **Usage and storage.** What you enter (your company, contacts, documents and postings) is stored
  in one SQLite file on your machine, `~/.till/till.db` or the path in `TILL_DB_PATH`. Diagnostics,
  backups and feedback reports you create stay in `~/.till` or `TILL_SUPPORT_DIR`. TILL itself opens
  no outbound connection unless you set one up: the MCP server talks over stdio or over 127.0.0.1,
  the Studio listens on 127.0.0.1 only, and five outbound connections exist once you set them up. A
  settlement source you save (macOS only) is fetched over HTTPS from the address you entered, when
  you ask or, if you choose `settlement.pull_mode` = `daily`, once a day (retried if it fails). A
  Shopify store you connect (the shop module, `shop.enabled`, off by default, macOS only) is called
  over HTTPS when you or your agent run a shop action. The status check asks it at most once a day
  (`shop.scope_check_interval`), and again 5 minutes after a failed check, unless a person asks
  again. A category search repeated within a week is answered from memory, and each agent seat may
  send at most 30 new category searches an hour (`shop.taxonomy.agent_searches_per_hour`). What a
  preview reads in the store is kept for 10 minutes, and each agent seat may run at most 20 previews
  an hour that read the store anew (`shop.preview.agent_previews_per_hour`). These limits count per
  running TILL: the Studio and the MCP server count apart, and a restart starts over. A bank you
  connect over EBICS is called over
  HTTPS at the address you entered for it: during the key exchange, whenever you fetch statements,
  and every day while TILL is running (`till up`, the command behind the Studio), with up to three
  attempts a day when the bank does not answer (you can turn the daily fetch off, and
  `TILL_EBICS_RUNTIME=off` removes the bank connection altogether).
  The fourth is the version check: if you answer yes when the Studio asks whether to look for new
  versions (`releases.update_check` is `ask` until you answer, `off` if you say no), TILL asks the
  npm registry whether a newer version is out and whether we warn about yours: once a day by default (every 6 hours or once a week under
  `releases.update_interval`), and when you click «Jetzt suchen».
  The fifth is exchange rates: once you set `fx.rates_load` (`off` by default) to `on_request` or
  `daily`, TILL asks the Swiss federal customs office for its published rates, when you or your
  agent ask for them and, with `daily`, once a day while TILL is running (up to three attempts).
- **Third-party sharing.** TILL shares nothing with anyone on its own. Two things leave your machine
  because other software sends them: `npm` or `npx` downloads the package from the npm registry,
  under npm's terms, and what your agent reads through TILL's tools becomes part of your
  conversation with your AI provider, under that provider's terms. Files TILL writes for you (an
  eCH-0217 return, a pain.001 payment file, an invoice PDF, a feedback report) leave only when you
  upload or send them yourself. TILL sends five kinds of request itself, each only after you set it
  up. A settlement source you saved is asked for its settlements with the token you entered for it
  and the date range; nothing from your books goes out with it. The token is kept in the macOS
  Keychain unless you point TILL at one you keep elsewhere: for a token in 1Password, TILL starts
  the 1Password command line tool, which reads it from your 1Password account and may connect to
  1Password to do so, and an environment variable or a dotenv file works once you switch that on. A
  Shopify store you connected receives the credentials of your own Shopify app (kept in the macOS
  Keychain) and what each shop action needs: a preview looks your items up in its catalog by their
  shop handle, a category search sends the words you typed, and, once a person allows writes
  (`shop.push.allowed`, off by default), a push sends the items you chose with their names, handles,
  descriptions (SEO texts included), variants, prices, SKUs, category, VAT class, status and files,
  a TILL marker on each product (the IDs of your book and the item), and the sales channels and
  collections you chose for them. The requests go to your `<name>.myshopify.com` store, and the
  files to the upload address that store hands out, which can be a storage host outside your store's
  address. Your postings, contacts and documents do not go with them. A bank you connected over
  EBICS receives your EBICS partner and user IDs, the public halves of the keys TILL made for the
  connection, and signed requests for your account statements. The private keys stay in the keystore
  file on your machine, and nothing from your books goes to the bank.
  The version check you allowed asks `registry.npmjs.org` for the list of published TILL versions,
  which holds the newest version number and our warnings about a version with an error
  (`releases.warnings` hides them), and, when there is a newer one, for that version's package
  details. TILL looks its own version up in that list on your machine; the request does not name it.
  npm sees your IP address and that this computer runs TILL, as with any download from npm; nothing
  from your books goes with it.
  The exchange rates you switched on come from the federal customs office's public address
  (`www.backend-rates.bazg.admin.ch`). It sees your IP address and, when TILL needs an earlier
  document, its date; nothing from your books goes with it, not even which currencies you use.
- **Data retention.** Your data stays on your disk until you delete it. Posted entries are
  append-only, as Swiss bookkeeping requires; a correction is a reversing entry. Deleting the
  database file and `~/.till` removes everything TILL stored. Keeping your books for the statutory
  period (OR Art. 958f) is your responsibility.
- **Contact.** Nomadik GmbH, Männedorf, Switzerland,
  [hello@tillbooks.ch](mailto:hello@tillbooks.ch). The privacy statement for the tillbooks.ch website
  is at [tillbooks.ch/en/legal](https://tillbooks.ch/en/legal/#datenschutz).

## What the beta does not do yet

- No payroll. TILL exports your employee data for your payroll provider and posts the wage journal
  you bring back. Pay slips, AHV and Swissdec stay with the provider.
- No MWST filing. TILL prepares the MWST-Abrechnung and writes the eCH-0217 file. You upload it and
  file in the ESTV ePortal yourself.
- No MWST on received consideration (vereinnahmte Entgelte). TILL computes the Abrechnung on agreed
  consideration (vereinbarte Entgelte) and refuses a period set up the other way.
- No email sending yet. TILL makes the PDF of an invoice, quote or reminder, and you send it from
  your own mail program. Sending through your own mail account is planned for a later beta
  release.
- German (de-CH) and English only. No French or Italian yet.
- No mobile app, and no Windows app. We do not test on Windows; the documented route there is
  [running TILL inside an agent](site-docs/mcp/run-inside-agent.mdx).
- The bank connection downloads statements and nothing else. With an EBICS contract from your bank,
  TILL fetches your camt.053 day-end statements on a schedule you set
  ([how to connect](site-docs/features/bank-ebics.mdx)). Verified on Zürcher Kantonalbank's test
  platform and in daily production use with one Swiss bank. Other Swiss banks with EBICS 3.0 follow
  the same SIX standard and should work; we have not tested them. Without an EBICS contract you
  download the statements from your eBanking and import them. TILL sends no payment to a bank: a
  payment is a pain.001 file you upload and release in your eBanking.
- On your own computer, backups run when you start them (Data & Backup, "Back up now"), not on a
  schedule. Keep a copy of the backup file somewhere other than the computer the books are on. (The
  self-hosting recipe replicates the book continuously with Litestream.)
- Several people in one book only on a server you host yourself. The local app is for one computer.
- No eBill sending, e-signature or online customer portal.

## Documentation

- [Quickstart](site-docs/quickstart.mdx) : install, first run, and connecting your agent
- [Run inside an agent](site-docs/mcp/run-inside-agent.mdx) : drive TILL over MCP with no machine of your own
- [Self-hosting in under an hour](site-docs/self-hosting/under-an-hour.mdx) : stand up a served instance
- [Documentation](site-docs/introduction.mdx) : the product guides and the MCP reference
- [Design](brand/DESIGN.md) : the design law this project builds to

## Before you use it

TILL keeps books, so [DISCLAIMER.md](DISCLAIMER.md) is worth two minutes: TILL is not tax advice,
you stay responsible for your own filings, and a beta deserves a parallel run before you rely on it.

Help is free and best effort during the beta, and paid help with setup and with moving from bexio is
available. [SUPPORT.md](SUPPORT.md) has the details.

## Contributing

- [CONTRIBUTING.md](CONTRIBUTING.md) : how to run it, and the rules that are not negotiable
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) : how we treat each other
- [SECURITY.md](SECURITY.md) : report vulnerabilities privately to security@tillbooks.ch
- [SUPPORT.md](SUPPORT.md) : where to ask questions

## License

MIT, Copyright (c) 2026 Nomadik GmbH. See [LICENSE](LICENSE).

TILL is an independent project. It is not affiliated with, endorsed by, or derived from bexio AG or
any other accounting vendor, and it copies no code, UI or trade dress from any of them.
