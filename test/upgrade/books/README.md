# Release books

One book per published release of the npm package `tillbooks`, written by that release itself and
opened by the current code in `test/upgrade/previous-release-book.test.mjs`.

| File | What |
|---|---|
| `<release>.sql.gz` | The whole book as SQL text: every table, row, index, trigger and view, and the schema generation. The suite rebuilds the SQLite file from it and proves the rebuild with `bookDigest`. |
| `<release>.json` | The note: the release, its npm integrity hash, the day it was built, the schema generation, the digest, and what the release itself answered (settings, journal, trial balance, fields, views, template, rules). |

The data is invented by `scripts/upgrade/build-release-book.mjs`: a demo company with a customised
setup, an untouched company, and a company with every list, yes or no and number setting off its
default (text and account settings stay as they are). Nothing in a
book comes from a real company, and the builder refuses output that names the computer it ran on.

It is SQL text and not the SQLite file because the private-data scan refuses a database in a shipped
path, where it cannot read the rows. Text is read by the scan like any other fixture.

## A new release

After `npm publish`, the release plan (`node ops/release.mjs plan <version>`, step UPGRADE) runs:

```sh
node scripts/upgrade/build-release-book.mjs --release <version>
npm run build
node --test test/upgrade/previous-release-book.test.mjs
```

Commit the two new files. Older books stay: `1.0.0-beta.5` is the last release at generation 19, so it
is the book that runs the migrations 20 to 32 and holds the setting that was retired later.

## What these books do not prove

The newest book is already at the current generation, so it runs no migration. The generation 19 book
has no retainers, time entries, purchase orders or payroll runs, so the data steps of generations 23 to
29 and 31 find nothing to change in it: a mistake in one of those steps is for that step's own test to
catch. The four recorded money default changes did not exist in 1.0.0-beta.5, so their old value is
read from the registry's own ledger, which `test/settings/money-defaults-u3.test.mjs` holds.
The suite fails when the newest book is neither this version nor the one before it.
