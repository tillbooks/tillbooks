# TILL plugin

TILL is a free, open-source (MIT) ERP for Swiss small businesses: sales, purchasing, payments, stock,
projects, books and MWST. This plugin connects your agent to TILL as a local MCP server. Every
function of TILL is a tool, and your books are one SQLite file on your own computer.

By default, the agent waits for your OK before it books anything, moves your money or grants access: it drafts, and you approve in the Studio, the app that shows what the
agent did. Every call the agent makes is recorded.

## Install

In Claude Code, add the marketplace once, then install the plugin from it:

```text
/plugin marketplace add tillbooks/tillbooks
/plugin install tillbooks@tillbooks
```

The same folder is a Cursor plugin: `.cursor-plugin/plugin.json` points Cursor at `mcp.json`, which
starts the same server.

## What the plugin runs

The plugin declares one MCP server and nothing else (no skills, hooks or scripts). In Claude it
connects to the TILL Studio running on your own machine:

```json
{ "type": "http", "url": "http://127.0.0.1:8788/mcp" }
```

Start the Studio first, in a terminal, and leave it running:

```bash
npx -y tillbooks@1.0.0-beta.12 up
```

`npx` downloads the `tillbooks` package from the npm registry (registry.npmjs.org) the first time.
The Studio listens on 127.0.0.1 only, so nothing outside your computer can reach it. You need
Node.js 22 or newer on macOS or Linux.

In Cursor, `mcp.json` starts the server itself over stdio (`npx -y tillbooks@1.0.0-beta.12 mcp`), so
there the Studio is only needed to see and approve drafts.

## Use it

Ask your agent to set up a company, post an entry, draft an invoice or prepare the MWST-Abrechnung.
To see and approve its drafts, start the Studio in a terminal:

```bash
npx -y tillbooks@1.0.0-beta.12 up
```

It opens at `http://127.0.0.1:8788` and listens on your own machine only.

Your books go to `~/.till/till.db`. Two environment variables are optional: `TILL_DB_PATH` puts the
ledger somewhere else, and `TILL_SUPPORT_DIR` moves the machine-scoped state (diagnostics, backups)
away from `~/.till`. Set them in your shell before you start your agent, or in your MCP client's
server configuration.

The full guides are in the
[site-docs folder](https://github.com/tillbooks/tillbooks/tree/HEAD/site-docs), and the source is at
[github.com/tillbooks/tillbooks](https://github.com/tillbooks/tillbooks).

## Privacy Policy

TILL is software you run yourself. Nomadik GmbH, which publishes it, does not run a server for it and
receives nothing from it.

- **Data collection.** TILL collects no data about you or how you use it: no account, no sign-up, no
  telemetry, no analytics. Error details are recorded only if you switch that on.
- **Usage and storage.** What you enter (your company, contacts, documents and postings) is stored
  in one SQLite file on your machine, `~/.till/till.db` or the path in `TILL_DB_PATH`. Diagnostics,
  backups and feedback reports you create stay in `~/.till` or `TILL_SUPPORT_DIR`. TILL itself opens
  no outbound connection unless you set one up: the MCP server talks to your agent over stdio or
  over 127.0.0.1, the Studio listens on 127.0.0.1 only, and five outbound connections exist once
  you set them up. A settlement source you save (macOS only) is fetched over HTTPS from the address
  you entered, when you ask or, if you choose `settlement.pull_mode` = `daily`, once a day (retried
  if it fails). A Shopify store you connect (the shop module, `shop.enabled`, off by default, macOS
  only) is called over HTTPS when you or your agent run a shop action. A bank you connect over EBICS
  is called over HTTPS at the address you entered for it: during the key exchange, whenever you
  fetch statements, and every day while TILL is running (`till up`, the command behind the Studio),
  with up to three attempts a day when the bank does not answer (you can turn the daily fetch off,
  and `TILL_EBICS_RUNTIME=off` removes the bank connection altogether).
  The fourth is the version check: if you answer yes when the Studio asks whether to look for new
  versions (`releases.update_check` is `ask` until you answer, `off` if you say no), TILL asks the
  npm registry whether a newer version is out and whether we warn about yours: once a day by default
  (every 6 hours or once a week under `releases.update_interval`), and when you click «Jetzt suchen».
  The fifth is exchange rates: once you set `fx.rates_load` (`off` by default) to `on_request` or
  `daily`, TILL asks the Swiss federal customs office for its published rates, when you or your
  agent ask for them and, with `daily`, once a day while TILL is running (up to three attempts).
- **Third-party sharing.** TILL shares nothing with anyone on its own. Two things leave your machine
  because other software sends them: `npx` downloads the package from the npm registry, under npm's
  terms, and what your agent reads through TILL's tools becomes part of your conversation with your
  AI provider, under that provider's terms. Files TILL writes for you (an eCH-0217 return, a
  pain.001 payment file, an invoice PDF, a feedback report) leave only when you upload or send them
  yourself. TILL sends five kinds of request itself, each only after you set it up. A settlement
  source you saved is asked for its settlements with the token you entered for it and the date
  range; nothing from your books goes out with it. The token is kept in the macOS Keychain unless
  you point TILL at one you keep elsewhere: for a token in 1Password, TILL starts the 1Password
  command line tool, which reads it from your 1Password account and may connect to 1Password to do
  so, and an environment variable or a dotenv file works once you switch that on. A Shopify store
  you connected receives the credentials of your own Shopify app (kept in the macOS Keychain) and
  what each shop action needs: a preview looks your items up in its catalog by their shop handle, a
  category search sends the words you typed, and, once a person allows writes (`shop.push.allowed`,
  off by default), a push sends the items you chose with their names, handles, descriptions (SEO
  texts included), variants, prices, SKUs, category, VAT class, status and files, a TILL marker on
  each product (the IDs of your book and the item), and the sales channels and collections you chose
  for them. The requests go to your `<name>.myshopify.com` store, and the files to the upload
  address that store hands out, which can be a storage host outside your store's address. Your
  postings, contacts and documents do not go with them. A bank you connected over EBICS receives
  your EBICS partner and user IDs, the public halves of the keys TILL made for the connection, and
  signed requests for your account statements. The private keys stay in the keystore file on your
  machine, and nothing from your books goes to the bank.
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

## License

MIT. Copyright (c) 2026 Nomadik GmbH. See
[LICENSE](https://github.com/tillbooks/tillbooks/blob/main/LICENSE).
