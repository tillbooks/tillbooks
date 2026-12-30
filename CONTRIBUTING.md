# Contributing to TILL

Thanks for your interest. This covers how to run TILL, the rules that keep it coherent, and what we
will not merge.

## Running it

TILL needs no credentials and no network. Everything runs offline.

```bash
npm install
npm run build          # tsc emits dist/
npm test               # the node:test suites
npm run check          # typecheck + house style + tests
node bin/till.mjs help
```

`npm test` builds first, so a clean checkout works. Node 22 or newer: the SQLite driver needs it.

The commands above cover the core: the engine, the MCP server, and the CLI. If you touch the Studio
under `app/`, install its dependencies and run the full gate, which builds the Studio and runs its
tests on top of `npm run check`:

```bash
npm run setup          # installs app/ dependencies too
npm run gate           # npm run check, plus the Studio build and tests
```

## The rules that are not negotiable

These are not style preferences. They are why the project can be trusted with money.

**Posted entries are append-only and immutable.** A correction is a reversing entry, never a
destructive edit. A change that mutates or deletes a posted entry will not be merged, whatever it
makes easier.

**Posting is idempotent.** A double-post must not double-count. If your change touches the posting
path, prove this in a test.

**Money is integer Rappen.** No floats anywhere on the money path. `0.1 + 0.2 !== 0.3` is not a
curiosity here, it is a defect that compounds across a year and then fails an audit. See
[src/money.ts](src/money.ts).

**One posting path.** Every financial effect delegates to the financial core. A second way to post
is the thing this architecture exists to prevent.

**TDD on the ledger core is mandatory.** Write the failing test first. This stays on even when we are
moving fast: it is what makes autonomy safe rather than reckless.

**Copy nothing.** Never copy code, UI assets, or trade dress from bexio, Gäld, or anyone else. Learn
what to build from public API docs and from observing your own accounts. Copied code poisons an MIT
repo, and we will not take the change.

## House style

- **No em dashes. Anywhere.** Use a colon, a comma, or parentheses. `npm run check:style`
  enforces this, and it runs as part of `npm run check` and `npm run gate`. En dashes are fine in
  real ranges (`B–F`, `8.1–3.8`).
- de-CH uses real umlauts (never `ae`/`oe`/`ue`) and never `ß`: Swiss German writes `ss`
  (`Grösse`, `schliessen`).
- Comments say why, not what. If the code needs a comment to explain what it does, fix the code.
- The design law is [brand/DESIGN.md](brand/DESIGN.md). One accent, one typeface, no decoration
  pretending to be signal.

## Sending a change

**A repair** can come straight away: open a pull request. If the error is new, say in it how to
reproduce it, with invented figures.

**A feature** starts with a request, not with code. Open
[Suggest a feature](https://github.com/tillbooks/tillbooks/issues/new?template=feature_request.yml), say
that you would like to build it, and wait for our yes. That way nobody builds something we cannot
take. A feature is a setting, and it is off until somebody turns it on: nothing changes for the
people who already use TILL, and everyone can use what you built.

`develop` is the integration branch. Fork the repo, work on a short-lived branch, and open a pull
request into `develop`.

This repo is published as a snapshot of the workshop where TILL is built, so an accepted pull request
goes there first: we apply your commits with you as their author (or name you as co-author if we have
to rework them), test them, and then merge your pull request here. The next release includes your
change, and your commits stay on `develop` under your name.

Conventional commits: `feat(scope):`, `fix(scope):`, `docs:`. Say what changed and why. A commit
message that says "fix bug" is not a commit message.

Before you open the PR: `npm run check` passes (run `npm run gate` as well if you touched the
Studio), and you have actually run the thing.

Three checks run on every pull request, and a maintainer can merge only when all three are green:

- **tests**: house style, typecheck and the full suites, on GitHub's runners. Your first pull request
  waits for a maintainer to approve the run.
- **tests included**: a change under `src/` or `app/src/` brings a test with it, one that fails
  without your change. When a change truly needs none (a rename, a comment), a maintainer waives it
  with the label `no tests needed`.
- **sign-off**: every commit carries `Signed-off-by: Your Name <you@example.com>`. `git commit -s`
  adds it. By signing off you certify the [Developer Certificate of Origin](https://developercertificate.org):
  you wrote the change, or have the right to submit it under the MIT licence. Forgot it? Run
  `git rebase --signoff develop` and force-push your branch.

A maintainer then reviews it. Expect questions: a review asks for changes far more often than it
rejects, and money-path changes always get a second look.

## What we will not merge

- Anything that edits or deletes a posted entry.
- Floats on the money path.
- A second posting path.
- Copied code or trade dress from another product.
- An em dash.
- A change with no test on the ledger core.

## Reporting bugs and security issues

Errors: open [Report an error](https://github.com/tillbooks/tillbooks/issues/new?template=bug_report.yml).
A clear report with steps beats a patch with none.

Security: do **not** open a public issue. See [SECURITY.md](SECURITY.md) and mail
security@tillbooks.ch.
