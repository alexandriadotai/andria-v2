# Alexandria task coordination

[Run execution](../run-execution.md)

## From waiting to a combined answer

```mermaid
stateDiagram-v2
    [*] --> Waiting: delegate sibling helpers
    Waiting --> Waiting: finish or retry before final card returns
    Waiting --> Quiet: last card returned and all stopped
    Waiting --> Combined: last card returned and any contributor
    Combined --> Answer: one parent wake with results and attachments
    Quiet --> [*]
    Answer --> [*]
```

`Join.tla` abstracts a successful locked return transaction as one step. Terminal
status alone does not release the barrier. Duplicate returns stutter. Fair progress
assumes that outstanding work eventually runs, not that a crashed worker recovers.
`Join.cfg` checks four siblings; the attachment set models one item per contributor.
The PostgreSQL property compares wakes, origin, result text and chart identities
at each batch boundary, including simultaneous retries and a stopped last card.

From the repository root, with Docker and a [TLA+ tools jar](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4):

```sh
(cd docs/models && java -cp "$TLA_JAR" tlc2.TLC -workers 2 -metadir "$(mktemp -d)" Join)
pnpm test:integration --spec=background-helpers
```

# What a warehouse reader sees

```mermaid
stateDiagram-v2
    [*] --> Missing
    Missing --> Syncing: first request
    Syncing --> Missing: first write fails
    Syncing --> Fresh: publish table metadata
    Fresh --> Stale: TTL or UTC window changed
    Stale --> Refreshing: next sync
    Fresh --> Refreshing: forced sync
    Refreshing --> Fresh: publish new generation
    Refreshing --> Previous: refresh fails
    Previous --> Refreshing: retry
    Fresh --> Blocked: metric signature mismatch
    Stale --> Blocked: metric signature mismatch
    Blocked --> Syncing: refresh with current mapping
    Blocked --> Missing: invalidate metric table
    Fresh --> Missing: invalidate noncreative table
    Fresh --> Fresh: creative table retained on invalidation
```

Publication is **per table**, not a transaction across sources. A replacement writes
an immutable Parquet file before swapping the metadata pointer. Readers materialize
that exact file or retry from new metadata if the file retired. A table can be absent
after invalidation; continuous replacement can exhaust the bounded retries. A failed
refresh does not make the previous data fresh. Raw creative and enrichment tables
are preserved. The sync TTL governs reuse, not whether SQL can read an old table.

```sh
pnpm exec vitest run warehouse.property.test.ts brand-warehouse.test.ts warehouse-posthog.test.ts
pnpm verify:slack-turn
```

Seed 203 compares SQL values and counts against the manifest returned **with that
query**, not a later filesystem read. The Slack replay provides the corresponding
user-visible payload, preview and warehouse evidence under `test-report/slack-turn`.
