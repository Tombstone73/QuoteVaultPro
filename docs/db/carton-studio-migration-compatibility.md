# Carton Studio migration compatibility

The DEV/MAIN reconciliation retains the complete protected journal from
`e89d7f62772f35a7e272344db4fd6e1fb95d6dde`. It keeps the existing
`0302_carton_studio` and `0305_carton_studio_release` SQL byte-for-byte.
`0305` is the common Carton Studio schema contract. It installs the schema
when absent and checks for the required relations and revision guard when
the earlier install already exists. Startup checks verify the six tables
and enabled revision guard after migration, including on the pooled
completed-ledger path.

| Database state | Expected handling |
| --- | --- |
| Fresh V2 install on the existing foundation | Drizzle applies the full journal. `0302` creates the schema and `0305` checks it. |
| Existing DEV ledger with `0302` and `0305` | Preserve both records. The existing schema and saved revisions are reused. |
| Existing MAIN ledger with `0305` and without `0302` | Preserve the absence of `0302`. Drizzle applies only entries newer than the stored timestamp frontier. The existing `0305` schema is reused. |

Both deployed ledgers were verified through `0306_inbound_sender_exception`
in the synchronization audit. At timestamp `1799280000000`, both record
`0305` with SHA-256
`a18b81ad5bc8962c219f9d2c68d98cf9a39ccc2d6127334465135936841154b6`.
DEV alone records `0302` at `1799020800000`. The live Carton table,
constraint, index, and trigger definitions matched. Older ledger differences
shared by DEV and MAIN still require their own evidence if investigated.
An environment's row count is not a substitute for checking migration
identity and the required catalog objects.

Keep the journal and manifest append-only. Do not backfill `0302` on MAIN,
delete it from DEV, change old SQL, or manually replay the Carton DDL. Use
the existing direct migration connection for rollout. The pooled lock
shortcut is unchanged and can fall back to the normal advisory lock when a
deployed ledger has fewer rows than the packaged journal. If a required
contract check fails, investigate the catalog and recorded lineage before
proposing any forward repair.

## Rehearsal

Run `npm run db:migrations:v2:preflight` and the repository's disposable
PostgreSQL harness with
`server/tests/cartonMigrationCompatibility.postgres.integration.ts`. The
harness runs the application migrator over the synthetic V2 foundation and
verifies every applied hash and timestamp. The compatibility suite migrates
two separate disposable databases through their respective journals,
checks each behavior at `0305`, then applies the common journal. It
compares the Carton catalog against the fresh install and verifies
unchanged historical ledger rows, table identities, and saved revisions.
The rehearsal uses generated business records and real migration executions.
The historical anomalies from the deployed ledgers are outside these
synthetic fixtures.

## Release

After independent review and owner approval, verify that the exact
candidate still descends from both current remote tips. Fast-forward DEV to
the candidate and verify its deployment and scoped operator workflows.
With production approval, fast-forward MAIN to the same SHA and verify its
deployment and migration readback. Leave the provider migration lock and the
DEV and MAIN database bindings in place. The Vercel Git exclusion names
only the reconciliation branch, which is for review.
