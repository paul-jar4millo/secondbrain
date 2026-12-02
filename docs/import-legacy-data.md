# Import legacy data

How to move the legacy vault and finance data into a fresh notes checkout
and SQLite ledger. Both imports run offline, with the server stopped, and
default to a dry run.

## Import the vault notes

With the server stopped, inspect a frozen, read-only copy of the legacy vault.
Run the dry-run and apply on the same system so both use the same filesystem
path rules. Dry-run is the default.

```sh
sb import vault --source /path/to/legacy-vault-copy
```

Review the report (notes to copy, projects/tasks to create, excluded finance
sources, skipped entries, and warnings). Prepare an empty notes Git checkout
with `git init -b main` and a fresh SQLite data directory outside it, then run
with `--apply`.

```sh
SB_DATA_DIR=/path/to/data SB_NOTES_DIR=/path/to/notes \
  sb import vault --source /path/to/legacy-vault-copy --apply
```

`--apply` copies notes and attachments byte-for-byte in a single Git commit
authored by `import`. Standalone project and task documents also remain at
their original paths as archival notes, preserving frontmatter and links.
SQLite holds the active records. The report lists documents that could only
be archived, finance inputs, and attachments excluded from the finance folder.
Imported done and cancelled tasks retain their status with an unknown closure
date.

Import uses the copied files' timestamps when legacy metadata has no valid
timestamp. The snapshot digest uses only the paths and bytes of imported
files. An interrupted run can resume against the same notes checkout and
database using `vault-import-manifest.json` in `SB_IMPORT_STATE_DIR`, which
defaults to `SB_DATA_DIR`.

## Import the finance ledger

With the server stopped, inspect a frozen, read-only copy of the legacy finance
sources (a vault root or finance directory containing `Datos-financieros.md`
and/or typed finance notes). Dry-run is the default.

```sh
sb import finance --source /path/to/legacy-vault-copy
```

Review the accounts, opening and regular movements, excluded items (such as
cash projections, obligations, or unfunded entries), and any warnings or
blocking errors. When ready, run with `--apply` against a fresh finance ledger
in `SB_DATA_DIR`. Pass `--expected-balances <file>` to verify the imported
account balances inside the same transaction; any mismatch rolls back all
ledger writes and exits non-zero.

```sh
SB_DATA_DIR=/path/to/data \
  sb import finance --source /path/to/legacy-vault-copy --apply \
  --expected-balances /path/to/expected-balances.json
```

SQLite records completion in the same transaction as the ledger writes.
Repeating the same snapshot leaves the ledger untouched and regenerates
`finance-import-manifest.json` under `SB_IMPORT_STATE_DIR` (defaults to
`SB_DATA_DIR`) if the report was lost.
