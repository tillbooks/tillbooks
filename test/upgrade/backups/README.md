# Release backups

`<release>.book.sql.gz` is a small invented book of three companies; `<release>.<n>.sql.gz` is one backup per company of it. The
published npm package made all four itself (`create_backup`), on 24.12.2026. They are kept as SQL text the way the release books
are (`../lib/book-sql.mjs`): the private-data scan reads text, and refuses a database it cannot look into.

It is a book of its own, not one of `../books/`: every party sits in a small place and no price or entry is a round amount, so the
scan, which knows real postcodes, towns and amounts, meets none of them by chance. Nothing in it comes from a real company.

`../backup-changes.test.mjs` opens the small book with the current code and compares each backup with it: an upgrade changes no
posted entry.

To add a release: install the package in an empty folder and run

```sh
node scripts/upgrade/build-release-backups.mjs --package <folder>/node_modules/tillbooks
```

Then give the test the new release: it compares only the files it names. Older ones stay. The builder refuses text that names the home or
work folder; a user or host name of under four letters, and `root`, it does not look for.
